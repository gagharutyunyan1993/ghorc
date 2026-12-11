//! The daemon: storage first (`store`); the core, the executor and the server follow.

pub mod store;
pub mod store_memory;
pub mod store_sqlite;

#[cfg(test)]
mod store_tests;
