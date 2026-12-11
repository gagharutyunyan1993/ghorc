//! The daemon (stage 2, `docs/v2/daemon-plan.md`). So far its storage (`store`), its attempt
//! executor (`exec`: the seam between the core and `run/`) and the attempt logs on disk
//! (`logs`); the core and the server follow.

pub mod exec;
pub mod logs;
pub mod store;
pub mod store_memory;
pub mod store_sqlite;

#[cfg(test)]
mod store_tests;
