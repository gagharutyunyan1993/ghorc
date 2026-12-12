use std::io::{stderr, stdin, stdout};

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    if argv.first().map(String::as_str) == Some("hook") {
        std::process::exit(ghorc::hook::main(&argv[1..]));
    }
    if argv.first().map(String::as_str) == Some("notify") {
        std::process::exit(ghorc::notify::main(&argv[1..]));
    }
    if matches!(
        argv.first().map(String::as_str),
        Some("install" | "uninstall" | "doctor")
    ) {
        std::process::exit(ghorc::autostart::main(&argv));
    }
    if argv.first().map(String::as_str) == Some("update") {
        std::process::exit(ghorc::update::main(&argv[1..]));
    }
    if argv.first().map(String::as_str) == Some("daemon") {
        std::process::exit(ghorc::daemon::server::main(&argv[1..]));
    }
    let code = ghorc::cli::run(&argv, &mut stdin(), &mut stdout(), &mut stderr());
    std::process::exit(code);
}
