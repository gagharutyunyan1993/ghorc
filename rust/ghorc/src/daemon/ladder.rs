//! The ladder of a silent worker (protocol 4.15). Only the points the rest of the core calls
//! are here: what they decide comes with the ladder itself.

use super::store::{LadderRow, SessionRow};
use crate::proto::{LadderInfo, SessionArgs};

/// The ladder of a session after its report `a`: progress starts it over.
pub(super) fn after_session(
    _a: &SessionArgs,
    known: Option<&SessionRow>,
    _now: u64,
) -> Option<LadderRow> {
    known.and_then(|k| k.ladder.clone())
}

/// What `status` shows of it.
pub(super) fn view(_row: &LadderRow) -> Option<LadderInfo> {
    None
}
