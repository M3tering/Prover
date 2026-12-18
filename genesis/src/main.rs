#![no_main]
sp1_zkvm::entrypoint!(main);

pub fn main() {
    let witness = sp1_zkvm::io::read_vec();
    sp1_zkvm::io::commit_slice(&rollup_genesis::public_values(&witness));
}
