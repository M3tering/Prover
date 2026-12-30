#[path = "../tests/support/mod.rs"]
mod support;
fn main() {
    let mut input = serde_json::from_reader(std::io::stdin()).unwrap();
    support::attach(&mut input);
    serde_json::to_writer(std::io::stdout(), &input).unwrap();
}
