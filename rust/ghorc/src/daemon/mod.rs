//! The daemon: the store (`store*`) and the core over it (`core*`, `check`). The executor and
//! the server are connected to the core through its two seams (`Executor`, `Host`).

pub mod check;
pub mod core;
mod core_cmds;
mod core_sched;
pub mod host;
pub mod store;
pub mod store_memory;
pub mod store_sqlite;

#[cfg(test)]
mod core_tests;
#[cfg(test)]
mod store_tests;
