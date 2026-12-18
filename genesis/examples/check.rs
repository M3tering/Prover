//! Recompute the public values locally before purchasing or generating a proof.
fn main() {
    let path = std::env::args_os().nth(1).expect("supply witness.rlp");
    let values = rollup_genesis::public_values(&std::fs::read(path).unwrap());
    println!("{}", alloy_primitives::hex::encode_prefixed(values));
}
