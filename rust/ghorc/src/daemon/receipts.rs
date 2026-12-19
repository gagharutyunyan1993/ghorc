//! `receipt_put` and `receipt_policy` in the core: the arguments are judged, the file is written
//! with the clock of the service and the program of the client. Who may ask at all is the rule
//! of every command that changes something (`server::may_control`).

use std::path::Path;

use serde_json::Value;
use windows_sys::Win32::Foundation::CloseHandle;
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
};

use super::check::*;
use super::core::{Core, Executor};
use super::store::Store;
use crate::proto::{ErrorBody, ErrorCode};
use crate::receipts::{
    Receipt, ReceiptPolicyArgs, ReceiptPolicyResult, ReceiptPutArgs, ReceiptPutResult, policy,
    project_name, store, validate,
};

fn internal(why: String) -> ErrorBody {
    ErrorBody::new(ErrorCode::Internal, why)
}

/// The full path of the program of `pid`; `None` when it cannot be asked.
fn image_of(pid: u32) -> Option<String> {
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: the handle is checked and closed here; the buffer is of the length given.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let ok = QueryFullProcessImageNameW(process, 0, buf.as_mut_ptr(), &mut len);
        CloseHandle(process);
        (ok != 0).then(|| String::from_utf16_lossy(&buf[..len as usize]))
    }
}

impl<S: Store, E: Executor> Core<S, E> {
    /// The home the receipts lie below and the program of the client.
    fn receipt_place(&self) -> Reply<(std::path::PathBuf, String)> {
        // The mock and the tests of the core may have no directory of their own.
        if !Path::new(&self.opts.home).is_absolute() {
            return Err(internal("no state directory for receipts".into()));
        }
        let client = self.client.and_then(image_of);
        let client = client.unwrap_or_else(|| "unknown".into());
        Ok((self.opts.home.clone().into(), client))
    }

    pub(super) fn receipt_policy(&mut self, now: u64, a: ReceiptPolicyArgs) -> Reply<Value> {
        let project =
            project_name(&a.project).ok_or_else(|| invalid("project: no such name", "project"))?;
        policy::check_globs(&a.never).map_err(|why| invalid(&why, "never"))?;
        let (home, client) = self.receipt_place()?;
        let stored = policy::Policy {
            project,
            never: a.never,
            received_ms: now,
            client,
        };
        policy::save(&home, &stored).map_err(internal)?;
        self.lines.push(format!(
            "receipt policy project={} globs={} client={}",
            stored.project,
            stored.never.len(),
            stored.client
        ));
        to_value(&ReceiptPolicyResult {
            project: stored.project,
            never: stored.never,
            received_at: rfc3339(now),
        })
    }

    pub(super) fn receipt_put(&mut self, now: u64, a: ReceiptPutArgs) -> Reply<Value> {
        let checked = validate(&a).map_err(|(field, why)| invalid(why, field))?;
        let (home, client) = self.receipt_place()?;
        let receipt = Receipt {
            profile: a.profile.clone(),
            tests_hash: checked.tests_hash.clone(),
            result: checked.result,
            at: a.at.clone(),
            received_ms: now,
            client: client.clone(),
            log: a.log,
            tests_from_diff: a.tests_from_diff,
        };
        let kept = store::save(&home, &checked.project, &checked.sha, receipt).map_err(internal)?;
        self.lines.push(format!(
            "receipt project={} sha={} profile={} result={} client={client}",
            checked.project,
            checked.sha,
            a.profile,
            checked.result.word()
        ));
        to_value(&ReceiptPutResult {
            project: checked.project,
            sha: checked.sha,
            profile: a.profile,
            tests_hash: checked.tests_hash,
            result: kept.result,
            at: kept.at,
            received_at: rfc3339(kept.received_ms),
            tests_from_diff: kept.tests_from_diff,
        })
    }
}
