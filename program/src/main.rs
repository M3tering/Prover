#![no_main]
sp1_zkvm::entrypoint!(main);
pub fn main() {
    let raw = sp1_zkvm::io::read_vec();
    let digest =
        m3tering_protocol::transition::digest(&raw).expect("invalid signed register batch");
    sp1_zkvm::io::commit_slice(digest.as_slice());
}
