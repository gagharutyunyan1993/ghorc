//! Stand-in server (see `ghorc::mock`). Prints `ready <pipe>` on stdout once the
//! pipe accepts connections; stops on its own after `--lifetime-s` seconds (default 300).

use std::sync::{Arc, Mutex};
use std::time::Duration;

use ghorc::mock::{self, Mock};
use ghorc::pipe::Stop;
use ghorc::transport::{self, Conns};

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
    // Nobody sets the stop event: this serves until the lifetime ends the process.
    let Ok(stop) = Stop::new() else {
        std::process::exit(1)
    };
    let conns = Arc::new(Conns::default());
    let served = transport::serve_until(listener, handler, &stop, usize::MAX, &conns, &|m| {
        eprintln!("ghorc-mockd: {m}")
    });
    if let Err(e) = served {
        eprintln!("ghorc-mockd: {e}");
        std::process::exit(1);
    }
}
