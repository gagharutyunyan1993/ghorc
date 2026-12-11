use std::io::{stderr, stdin, stdout};

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let code = ghorc::cli::run(&argv, &mut stdin(), &mut stdout(), &mut stderr());
    std::process::exit(code);
}
