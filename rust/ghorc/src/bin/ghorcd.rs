//! `ghorcd.exe`: the daemon as a program of the Windows subsystem, without a console of its
//! own, for the scheduler (plan 6.1, item 1). The same code as `ghorc daemon`.
#![windows_subsystem = "windows"]

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    // The probe of the service times the start of this program (`daemon::host::probe`).
    if argv.first().map(String::as_str) == Some("--probe") {
        return;
    }
    if argv.first().map(String::as_str) == Some("doctor") {
        std::process::exit(ghorc::autostart::main(&argv));
    }
    std::process::exit(ghorc::daemon::server::main(&argv));
}
