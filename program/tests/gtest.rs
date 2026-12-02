use ::noria_attest_client::{
    NoriaAttestClient as _, NoriaAttestClientCtors as _, NoriaAttestClientProgram, attest::*,
};
use sails_rs::prelude::futures::StreamExt as _;
#[allow(unused_imports)]
use sails_rs::{client::*, gtest::*, prelude::*};

const ADMIN: u64 = DEFAULT_USER_ALICE;
const WRITER: u64 = DEFAULT_USER_BOB;
const OUTSIDER: u64 = DEFAULT_USER_CHARLIE;

fn hash(byte: u8) -> H256 {
    H256::from([byte; 32])
}

/// Deploys the program as `ADMIN` with `WRITER` allowed to record events.
async fn deploy() -> (GtestEnv, Actor<NoriaAttestClientProgram, GtestEnv>) {
    let env = GtestEnv::system_default();
    env.system().mint_to(WRITER, DEFAULT_USERS_INITIAL_BALANCE);
    env.system()
        .mint_to(OUTSIDER, DEFAULT_USERS_INITIAL_BALANCE);
    let code_id = env.system().submit_code(::noria_attest::WASM_BINARY);
    let program = env
        .deploy::<NoriaAttestClientProgram>(code_id, b"salt".to_vec())
        .new(vec![ActorId::from(WRITER)])
        .await
        .unwrap();
    (env, program)
}

#[tokio::test]
async fn writer_appends_event_and_emits_it() {
    let (_env, program) = deploy().await;
    let mut attest = program.attest();
    let mut events = attest.listen().await.unwrap();

    let outcome = attest
        .record_time_event(
            "noria:hr:time_entry:1:v1".into(),
            hash(1),
            1_700_000_000,
            hash(9),
            0x0103,
        )
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(outcome.seq, 1);
    assert!(!outcome.already_recorded);

    let record = attest
        .get_record("noria:hr:time_entry:1:v1".into())
        .await
        .unwrap()
        .expect("record stored");
    assert_eq!(record.seq, 1);
    assert_eq!(record.payload_hash, hash(1));
    assert_eq!(record.occurred_at_unix, 1_700_000_000);
    assert_eq!(record.employee_id_hash, hash(9));
    assert_eq!(record.event_type_code, 0x0103);
    assert_eq!(record.recorded_at_block, outcome.recorded_at_block);

    let (source, event) = events.next().await.unwrap();
    assert_eq!(source, program.id());
    assert_eq!(
        event,
        events::AttestEvents::TimeEventRecorded {
            seq: 1,
            idempotency_key: "noria:hr:time_entry:1:v1".into(),
            payload_hash: hash(1),
            occurred_at_unix: 1_700_000_000,
            employee_id_hash: hash(9),
            event_type_code: 0x0103,
        }
    );

    let info = attest.info().await.unwrap();
    assert_eq!(info.admin, ActorId::from(ADMIN));
    assert_eq!(info.writers, vec![ActorId::from(WRITER)]);
    assert_eq!(info.total_records, 1);
}

#[tokio::test]
async fn same_key_same_hash_is_idempotent() {
    let (_env, program) = deploy().await;
    let mut attest = program.attest();

    let first = attest
        .record_time_event("k".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap();
    let second = attest
        .record_time_event("k".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap();

    assert_eq!(second.seq, first.seq);
    assert_eq!(second.recorded_at_block, first.recorded_at_block);
    assert!(second.already_recorded);
    assert_eq!(attest.info().await.unwrap().total_records, 1);
}

#[tokio::test]
async fn same_key_different_hash_is_rejected() {
    let (_env, program) = deploy().await;
    let mut attest = program.attest();

    attest
        .record_time_event("k".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap();
    let err = attest
        .record_time_event("k".into(), hash(3), 10, hash(2), 1)
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(
        err,
        AttestError::HashMismatch {
            existing_payload_hash: hash(1)
        }
    );

    let record = attest.get_record("k".into()).await.unwrap().unwrap();
    assert_eq!(record.payload_hash, hash(1));
    assert_eq!(attest.info().await.unwrap().total_records, 1);
}

#[tokio::test]
async fn only_admin_and_writers_can_record() {
    let (_env, program) = deploy().await;
    let mut attest = program.attest();

    let err = attest
        .record_time_event("k".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(OUTSIDER.into())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err, AttestError::Unauthorized);

    // The admin can write directly (fallback mode without vouchers).
    attest
        .record_time_event("admin".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(ADMIN.into())
        .await
        .unwrap()
        .unwrap();

    // Writers cannot manage writers.
    let err = attest
        .add_writer(OUTSIDER.into())
        .with_actor_id(WRITER.into())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err, AttestError::Unauthorized);

    // The admin can add and remove writers.
    attest
        .add_writer(OUTSIDER.into())
        .with_actor_id(ADMIN.into())
        .await
        .unwrap()
        .unwrap();
    attest
        .record_time_event("outsider".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(OUTSIDER.into())
        .await
        .unwrap()
        .unwrap();
    attest
        .remove_writer(OUTSIDER.into())
        .with_actor_id(ADMIN.into())
        .await
        .unwrap()
        .unwrap();
    let err = attest
        .record_time_event("outsider-2".into(), hash(1), 10, hash(2), 1)
        .with_actor_id(OUTSIDER.into())
        .await
        .unwrap()
        .unwrap_err();
    assert_eq!(err, AttestError::Unauthorized);
    assert_eq!(attest.info().await.unwrap().total_records, 2);
}

#[tokio::test]
async fn invalid_keys_are_rejected() {
    let (_env, program) = deploy().await;
    let mut attest = program.attest();

    for key in [String::new(), "x".repeat(129)] {
        let err = attest
            .record_time_event(key, hash(1), 10, hash(2), 1)
            .with_actor_id(WRITER.into())
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(err, AttestError::InvalidKey);
    }
    assert!(attest.get_record(String::new()).await.unwrap().is_none());
}
