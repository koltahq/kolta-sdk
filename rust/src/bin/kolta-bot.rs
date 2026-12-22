//! `kolta-bot keygen`: a new ML-DSA-65 key for a bot.

use kolta_sdk::PrivateJwk;

fn main() {
    if std::env::args().skip(1).ne(["keygen"]) {
        eprintln!("usage: kolta-bot keygen");
        std::process::exit(2);
    }
    let key = PrivateJwk::generate();
    println!("# Private JWK: keep it secret. It is the bot's key.");
    println!("{}", serde_json::to_string(&key).expect("strings"));
    println!("# Public JWK: register it on the bot in Kolta.");
    println!("{}", serde_json::to_string(&key.public).expect("strings"));
}
