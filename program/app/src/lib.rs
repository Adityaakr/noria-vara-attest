#![no_std]

//! NorIA attendance attestation program.
//!
//! Append-only registry of HR time events. Each event is identified by the
//! caller's `idempotency_key` and stores only hashes and minimal indices
//! (no personal data):
//!
//! - re-sending the same key with the same `payload_hash` is a no-op that
//!   returns the existing record (idempotent);
//! - re-sending the same key with a different `payload_hash` fails with
//!   `AttestError::HashMismatch` and changes nothing;
//! - only the admin (the account that deployed the program) and accounts the
//!   admin added as writers can record events.

use core::cell::RefCell;
use sails_rs::collections::{BTreeMap, BTreeSet};
use sails_rs::prelude::*;
use sha2::{Digest, Sha256};

/// Longest accepted idempotency key, in bytes. Bounds per-record storage.
pub const MAX_KEY_LEN: usize = 128;

/// Most writers the admin can register. Bounds the writer set.
pub const MAX_WRITERS: usize = 16;

/// One anchored time event, as stored on chain.
#[sails_rs::sails_type]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TimeEventRecord {
    /// 1-based position in the append-only log (the on-chain counter).
    pub seq: u64,
    /// SHA-256 of the canonical JSON payload kept off chain.
    pub payload_hash: H256,
    /// Event time, Unix seconds (UTC).
    pub occurred_at_unix: u64,
    /// Keyed hash of the employee id (HMAC-SHA256 computed by the bridge).
    pub employee_id_hash: H256,
    /// Compact event kind/type code (see the bridge README).
    pub event_type_code: u16,
    /// Block height at which the record was first written.
    pub recorded_at_block: u32,
    /// Block timestamp (Unix milliseconds) at which the record was first written.
    pub recorded_at_ms: u64,
}

/// Result of a successful `RecordTimeEvent` call.
#[sails_rs::sails_type]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RecordOutcome {
    /// Position of the record in the log.
    pub seq: u64,
    /// Block height at which the record was first written.
    pub recorded_at_block: u32,
    /// `true` when the key already existed with the same hash (nothing written).
    pub already_recorded: bool,
}

/// Errors returned by `RecordTimeEvent` and the admin commands.
#[sails_rs::sails_type]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AttestError {
    /// The caller is neither the admin nor a registered writer.
    Unauthorized,
    /// The key is already recorded with a different payload hash.
    HashMismatch { existing_payload_hash: H256 },
    /// The key is empty or longer than `MAX_KEY_LEN` bytes.
    InvalidKey,
    /// The writer set already holds `MAX_WRITERS` accounts.
    TooManyWriters,
}

/// Summary of the program state.
#[sails_rs::sails_type]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttestInfo {
    pub admin: ActorId,
    pub writers: Vec<ActorId>,
    pub total_records: u64,
}

/// Events emitted by the `Attest` service.
#[sails_rs::event]
#[sails_rs::sails_type]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AttestEvents {
    /// A new time event was appended to the log.
    TimeEventRecorded {
        seq: u64,
        idempotency_key: String,
        payload_hash: H256,
        occurred_at_unix: u64,
        employee_id_hash: H256,
        event_type_code: u16,
    },
    WriterAdded {
        writer: ActorId,
    },
    WriterRemoved {
        writer: ActorId,
    },
}

/// Map key of a record: SHA-256 of its idempotency key.
///
/// Fixed-size keys are stored inside the map's nodes, so a lookup touches only a few memory pages.
/// String keys live in their own heap allocations, and comparing against each one touches another
/// page. Gear charges gas per memory page a message touches, so with string keys the cost per event
/// kept growing with the size of the log (about 2.5 times after 40,000 records).
pub type RecordKey = [u8; 32];

pub fn record_key(idempotency_key: &str) -> RecordKey {
    Sha256::digest(idempotency_key.as_bytes()).into()
}

/// Program state.
#[derive(Default)]
pub struct AttestState {
    pub admin: ActorId,
    pub writers: BTreeSet<ActorId>,
    pub records: BTreeMap<RecordKey, TimeEventRecord>,
    pub total_records: u64,
}

impl AttestState {
    fn can_write(&self, who: ActorId) -> bool {
        who == self.admin || self.writers.contains(&who)
    }
}

pub struct Attest<'a> {
    state: &'a RefCell<AttestState>,
}

impl<'a> Attest<'a> {
    pub fn new(state: &'a RefCell<AttestState>) -> Self {
        Self { state }
    }
}

#[sails_rs::service(events = AttestEvents)]
impl Attest<'_> {
    /// Append a time event. Idempotent on (`idempotency_key`, `payload_hash`).
    #[export(unwrap_result)]
    pub fn record_time_event(
        &mut self,
        idempotency_key: String,
        payload_hash: H256,
        occurred_at_unix: u64,
        employee_id_hash: H256,
        event_type_code: u16,
    ) -> Result<RecordOutcome, AttestError> {
        let caller = Syscall::message_source();
        let mut state = self.state.borrow_mut();
        if !state.can_write(caller) {
            return Err(AttestError::Unauthorized);
        }
        if idempotency_key.is_empty() || idempotency_key.len() > MAX_KEY_LEN {
            return Err(AttestError::InvalidKey);
        }

        let key = record_key(&idempotency_key);
        if let Some(existing) = state.records.get(&key) {
            if existing.payload_hash != payload_hash {
                return Err(AttestError::HashMismatch {
                    existing_payload_hash: existing.payload_hash,
                });
            }
            return Ok(RecordOutcome {
                seq: existing.seq,
                recorded_at_block: existing.recorded_at_block,
                already_recorded: true,
            });
        }

        let seq = state.total_records + 1;
        let recorded_at_block = Syscall::block_height();
        let record = TimeEventRecord {
            seq,
            payload_hash,
            occurred_at_unix,
            employee_id_hash,
            event_type_code,
            recorded_at_block,
            recorded_at_ms: Syscall::block_timestamp(),
        };
        state.records.insert(key, record);
        state.total_records = seq;
        drop(state);

        self.emit_event(AttestEvents::TimeEventRecorded {
            seq,
            idempotency_key,
            payload_hash,
            occurred_at_unix,
            employee_id_hash,
            event_type_code,
        })
        .expect("failed to emit event");

        Ok(RecordOutcome {
            seq,
            recorded_at_block,
            already_recorded: false,
        })
    }

    /// Admin only: allow `writer` to record events.
    #[export(unwrap_result)]
    pub fn add_writer(&mut self, writer: ActorId) -> Result<(), AttestError> {
        let mut state = self.state.borrow_mut();
        if Syscall::message_source() != state.admin {
            return Err(AttestError::Unauthorized);
        }
        if state.writers.contains(&writer) {
            return Ok(());
        }
        if state.writers.len() >= MAX_WRITERS {
            return Err(AttestError::TooManyWriters);
        }
        state.writers.insert(writer);
        drop(state);
        self.emit_event(AttestEvents::WriterAdded { writer })
            .expect("failed to emit event");
        Ok(())
    }

    /// Admin only: revoke a writer.
    #[export(unwrap_result)]
    pub fn remove_writer(&mut self, writer: ActorId) -> Result<(), AttestError> {
        let mut state = self.state.borrow_mut();
        if Syscall::message_source() != state.admin {
            return Err(AttestError::Unauthorized);
        }
        if state.writers.remove(&writer) {
            drop(state);
            self.emit_event(AttestEvents::WriterRemoved { writer })
                .expect("failed to emit event");
        }
        Ok(())
    }

    /// The stored record for `idempotency_key`, if any.
    #[export]
    pub fn get_record(&self, idempotency_key: String) -> Option<TimeEventRecord> {
        self.state
            .borrow()
            .records
            .get(&record_key(&idempotency_key))
            .cloned()
    }

    /// Admin, writers and record count.
    #[export]
    pub fn info(&self) -> AttestInfo {
        let state = self.state.borrow();
        AttestInfo {
            admin: state.admin,
            writers: state.writers.iter().copied().collect(),
            total_records: state.total_records,
        }
    }
}

pub struct Program {
    state: RefCell<AttestState>,
}

#[sails_rs::program]
impl Program {
    /// Deploy the program. The deployer becomes the admin; `writers` may record events.
    pub fn new(writers: Vec<ActorId>) -> Self {
        assert!(writers.len() <= MAX_WRITERS, "too many writers");
        let state = AttestState {
            admin: Syscall::message_source(),
            writers: writers.into_iter().collect(),
            ..Default::default()
        };
        Self {
            state: RefCell::new(state),
        }
    }

    pub fn attest(&self) -> Attest<'_> {
        Attest::new(&self.state)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sails_rs::gstd::services::Service as _;

    fn state_with_writer(admin: ActorId, writer: ActorId) -> RefCell<AttestState> {
        let mut writers = BTreeSet::new();
        writers.insert(writer);
        RefCell::new(AttestState {
            admin,
            writers,
            ..Default::default()
        })
    }

    #[test]
    fn writer_appends_and_duplicate_is_idempotent() {
        let writer = ActorId::from(2);
        let state = state_with_writer(ActorId::from(1), writer);
        Syscall::with_message_source(writer);
        Syscall::with_block_height(10);
        let mut service = Attest::new(&state).expose(0);

        let hash = H256::from([7u8; 32]);
        let first = service
            .record_time_event("k1".into(), hash, 1, H256::zero(), 3)
            .unwrap();
        assert_eq!(first.seq, 1);
        assert!(!first.already_recorded);

        Syscall::with_block_height(11);
        let again = service
            .record_time_event("k1".into(), hash, 1, H256::zero(), 3)
            .unwrap();
        assert_eq!(again.seq, 1);
        assert_eq!(again.recorded_at_block, 10);
        assert!(again.already_recorded);
        assert_eq!(service.info().total_records, 1);
    }

    #[test]
    fn mismatch_and_bad_input_are_rejected() {
        let writer = ActorId::from(2);
        let state = state_with_writer(ActorId::from(1), writer);
        Syscall::with_message_source(writer);
        let mut service = Attest::new(&state).expose(0);

        let hash = H256::from([7u8; 32]);
        service
            .record_time_event("k1".into(), hash, 1, H256::zero(), 3)
            .unwrap();
        let err = service
            .record_time_event("k1".into(), H256::from([8u8; 32]), 1, H256::zero(), 3)
            .unwrap_err();
        assert_eq!(
            err,
            AttestError::HashMismatch {
                existing_payload_hash: hash
            }
        );
        let long_key = "x".repeat(MAX_KEY_LEN + 1);
        assert_eq!(
            service
                .record_time_event(long_key, hash, 1, H256::zero(), 3)
                .unwrap_err(),
            AttestError::InvalidKey
        );

        Syscall::with_message_source(ActorId::from(99));
        assert_eq!(
            service
                .record_time_event("k2".into(), hash, 1, H256::zero(), 3)
                .unwrap_err(),
            AttestError::Unauthorized
        );
    }
}
