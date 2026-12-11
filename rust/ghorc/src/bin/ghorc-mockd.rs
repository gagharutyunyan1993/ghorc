//! Stand-in server (see `ghorc::mock`). Prints `ready <pipe>` on stdout once the
//! pipe accepts connections; stops on its own after `--lifetime-s` seconds (default 300).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ghorc::mock::{self, Mock};
use ghorc::transport;

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let (opts, lifetime_s) = match mock::parse_options(&argv) {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("ghorc-mockd: {message}");
            std::process::exit(2);
        }
    };
    let pipe = opts.pipe.clone();
    let listener = match transport::bind(&pipe) {
        Ok(listener) => listener,
        Err(e) => {
            eprintln!("ghorc-mockd: cannot create {pipe}: {e}");
            std::process::exit(1);
        }
    };
    let handler = mock::handler(Arc::new(Mutex::new(Mock::new(opts, mock::now_ms()))));
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(lifetime_s));
        std::process::exit(0);
    });
    println!("ready {pipe}");
    if let Err(e) = transport::serve(listener, handler) {
        eprintln!("ghorc-mockd: {e}");
        std::process::exit(1);
    }
}
