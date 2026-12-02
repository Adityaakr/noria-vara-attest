//! Gas per `RecordTimeEvent` as the log grows. Not part of the normal test run:
//!
//! ```sh
//! cargo test --release --test gas_growth -- --ignored --nocapture
//! GAS_GROWTH_MAX=400000 cargo test --release --test gas_growth -- --ignored --nocapture
//! ```
//!
//! gtest charges the same gas schedule as the Vara runtime but no transaction fee, so the numbers
//! are the gas part of the cost only.
use ::noria_attest_client::{
    NoriaAttestClient as _, NoriaAttestClientCtors as _, NoriaAttestClientProgram, attest::*,
};
#[allow(unused_imports)]
use sails_rs::{client::*, gtest::*, prelude::*};

const WRITER: u64 = DEFAULT_USER_BOB;
/// Inserts averaged at each checkpoint.
const SAMPLE: u64 = 20;

#[tokio::test]
#[ignore = "benchmark; run with --ignored"]
async fn gas_per_record_as_the_log_grows() {
    let max: u64 = std::env::var("GAS_GROWTH_MAX")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(40_000);
    let env = GtestEnv::system_default();
    env.system()
        .mint_to(WRITER, DEFAULT_USERS_INITIAL_BALANCE * 10_000);
    let code_id = env.system().submit_code(::noria_attest::WASM_BINARY);
    let program = env
        .deploy::<NoriaAttestClientProgram>(code_id, b"salt".to_vec())
        .new(vec![ActorId::from(WRITER)])
        .await
        .unwrap();
    let mut attest = program.attest();
    let mut stored = 0u64;
    let mut record = async |n: u64| {
        attest
            .record_time_event(
                format!("noria:hr:time_entry:{}:v1", 1_000_000 + n),
                H256::from_low_u64_be(n + 1),
                1_700_000_000 + n,
                H256::from_low_u64_be(n % 300),
                0x0103,
            )
            .with_actor_id(WRITER.into())
            .await
            .unwrap()
            .unwrap();
    };

    println!("records_stored  avg_gas_per_record");
    for checkpoint in [
        0u64, 1_000, 10_000, 40_000, 100_000, 200_000, 400_000, 1_000_000,
    ] {
        if checkpoint > max {
            break;
        }
        while stored < checkpoint {
            record(stored).await;
            stored += 1;
        }
        let before = env.system().balance_of(WRITER);
        for _ in 0..SAMPLE {
            record(stored).await;
            stored += 1;
        }
        let spent = before - env.system().balance_of(WRITER);
        let gas = spent / SAMPLE as u128 / sails_rs::gtest::constants::VALUE_PER_GAS;
        println!("{checkpoint:>14}  {gas}");
    }
}
