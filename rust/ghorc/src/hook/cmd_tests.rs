//! U cases of H2 that check command reading (`docs/v2/hooks-cases.md`), and the parity of the port
//! with `lib/cmd.cjs` 1.1.x on the strings of the H2 test files (`tests/v2/cmd-parity-gen.cjs`).

use std::time::Instant;

use serde_json::Value;

use super::*;
use crate::hook::config::Pattern;

const PARITY: &str = include_str!("testdata/cmd-parity.json");

fn hit(command: &str, patterns: &[&str], ps: bool) -> bool {
    let compiled: Vec<Pattern> = patterns
        .iter()
        .map(|p| Pattern::compile(p, true).unwrap())
        .collect();
    matches(command, ps, |v| -> Result<bool, String> {
        for p in &compiled {
            if p.is_match(v)? {
                return Ok(true);
            }
        }
        Ok(false)
    })
    .unwrap()
}

const NPM_TEST: &[&str] = &[r"^npm\s+test\b"];

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_string())
        .collect()
}

#[test]
fn every_fixed_pattern_compiles() {
    let all: &[&LazyLock<Re>] = &[
        &ENV_PREFIX,
        &RUNNER_PREFIX,
        &WRAPPER_PREFIX,
        &SUDO_PREFIX,
        &EXTRA_PREFIX,
        &SLOT_START,
        &X2_FLOW,
        &X2_ASSIGN,
        &X2_REDIR,
        &X2_AT,
        &X2_WSL,
        &X2_COREPACK,
        &X2_CROSS_ENV,
        &X2_BUILTIN,
        &X2_POWERSHELL,
        &NPX_PREFIX,
        &NODE_RUNNER,
        &NPM_OPTS,
        &NPM_RUN_SCRIPT,
        &NPM_T,
        &WORD_HEAD,
        &WRAPPED_QUOTE,
        &WRAPPED_QUOTE_PS,
        &PS_WRAPPER,
        &PS_GREEDY,
        &HEAD_NAME,
        &QUOTE_AT,
        &QUOTE_AT_PS,
        &QUOTED,
        &QUOTED_PS,
        &DQ_SUBS,
        &HEREDOC_OP_MASK_COMMENT,
        &HEREDOC_OP,
        &STDIN_PRE,
        &STAGE_HEREDOC,
        &STAGE_REDIR,
        &STAGE_INPUT,
        &NO_REDIR,
        &UNIT_CUT,
        &ECHO_HEAD,
        &ECHO_STRIP,
        &ECHO_FLAGS,
        &ECHO_PARTS,
        &XARGS_STAGE,
        &ENCODED,
        &SAFE_QUOTED,
        &JOIN_LINES,
        &UNBS,
        &QUOTED_CMD_POS,
        &CUT,
        &QUOTED_PROGRAM,
        &START_PROCESS,
    ];
    for re in all.iter().copied() {
        LazyLock::force(re);
    }
    for re in [
        &QUOTED_SLOT_PATH,
        &QUOTED_WARP_URI,
        &QUOTED_HC_VERB,
        &QUOTED_HERDR_VERB,
        &SP_TOKENS,
        &SP_ARGS,
    ] {
        LazyLock::force(re);
    }
}

/// segments() and variants() equal those of cmd.cjs 1.1.x on every string of the H2 test files.
#[test]
fn parity_with_cmd_cjs() {
    let data: Value = serde_json::from_str(PARITY).unwrap();
    let cases = data["cases"].as_array().unwrap();
    assert!(cases.len() > 3000, "{}", cases.len());
    let mut bad = Vec::new();
    for case in cases {
        let c = case["c"].as_str().unwrap();
        let ps = case["ps"].as_bool().unwrap();
        let segs = segments(c, ps);
        let want = strings(&case["segs"]);
        if segs != want {
            bad.push(format!(
                "segments {c:?} ps={ps}:\n  rust {segs:?}\n  js   {want:?}"
            ));
            continue;
        }
        for (s, wv) in segs.iter().zip(case["vars"].as_array().unwrap()) {
            let got = variants(s);
            let want = strings(wv);
            if got != want {
                bad.push(format!("variants {s:?}:\n  rust {got:?}\n  js   {want:?}"));
            }
        }
    }
    assert!(
        bad.is_empty(),
        "{} differences, first:\n{}",
        bad.len(),
        bad[..bad.len().min(12)].join("\n")
    );
}

/// heavy-forms.test.cjs:71: every form family, deny and allow, with the table's heavy patterns.
#[test]
fn heavy_form_families() {
    let data: Value = serde_json::from_str(PARITY).unwrap();
    let heavy: Vec<String> = strings(&data["heavy"]);
    let heavy: Vec<&str> = heavy.iter().map(String::as_str).collect();
    let fams = data["families"].as_object().unwrap();
    assert_eq!(fams.len(), 13);
    for (name, fam) in fams {
        for (k, want) in [(0, true), (1, false)] {
            for f in fam[k].as_array().unwrap() {
                let (c, ps) = match f {
                    Value::String(s) => (s.as_str(), false),
                    o => (o["ps"].as_str().unwrap(), true),
                };
                assert_eq!(hit(c, &heavy, ps), want, "{name}: {c:?} ps={ps}");
            }
        }
    }
}

/// review040.test.cjs:112: shell wrappers, substitutions, call operators and npm options.
#[test]
fn wrappers_and_substitutions_do_not_hide_a_heavy_command() {
    let re = &[r"^npm\s+test\b", r"^npm\s+run\s+test:e2e\b"];
    for c in [
        r#"bash -c "cd app && npm test""#,
        "sh -c 'npm test'",
        "cmd /c npm test",
        r#"cmd.exe /c "npm test""#,
        r#"powershell -NoProfile -ExecutionPolicy Bypass -Command "cd app; npm test""#,
        r#"pwsh -c "npm run test:e2e""#,
        "echo $(npm test)",
        r#"echo "$(npm test)""#,
        "echo `npm test`",
        "& npm test",
        "foo & npm test",
        "(npm test)",
        "if ($x) { npm test }",
        "npm --prefix app test",
        "npm -C app run test:e2e",
        "npm --silent run test:e2e",
        "npm run-script test:e2e",
        "call npm test",
        r#"FOO=1 bash -c "BAR=2 npm test""#,
    ] {
        assert!(hit(c, re, false), "{c}");
    }
    for c in [
        r#"git commit -m "run npm test""#,
        "echo npm test",
        r#"grep -r "npm test" ."#,
        r#"echo "cmd /c npm test""#,
        "npm run test:unit",
    ] {
        assert!(!hit(c, re, false), "{c}");
    }
}

/// v051.test.cjs:23: PowerShell quoting.
#[test]
fn powershell_quoting() {
    assert!(hit(r#"cd "D:\a\"; npm test; echo "x""#, NPM_TEST, true));
    assert!(hit(
        r#"powershell -Command "cd \"D:\a\\"; npm test""#,
        NPM_TEST,
        false
    ));
    assert!(hit(
        r#"pwsh -NoProfile -Command "cd 'D:\a\'; npm test""#,
        NPM_TEST,
        false
    ));
    assert!(!hit(r#"echo "npm test""#, NPM_TEST, true));
    assert!(
        !hit(r#"echo "a `" npm test""#, NPM_TEST, true),
        "backtick escapes the quote"
    );
}

/// v051.test.cjs:35: heredoc bodies are not commands, the command lines around them are.
#[test]
fn heredoc_bodies() {
    let doc = "cat > notes.md <<'EOF'\n# Checks\nrun npm test before merging\nnpm test\nEOF";
    assert!(!hit(doc, NPM_TEST, false));
    assert!(hit("cat <<EOF\nbody\nEOF\nnpm test", NPM_TEST, false));
    assert!(hit("cat <<EOF && npm test\nbody\nEOF", NPM_TEST, false));
    assert!(hit("cat <<EOF; npm test\nbody\nEOF", NPM_TEST, false));
    assert!(
        !hit("cat <<-EOF\n\tnpm test\n\tEOF", NPM_TEST, false),
        "<<- tab-indented terminator"
    );
    assert!(
        !hit("cat <<\"EOF\"\r\nnpm test\r\nEOF\r\n", NPM_TEST, false),
        "CRLF terminator"
    );
    assert!(
        !hit("cat <<A <<B\nnpm test\nA\nnpm test\nB", NPM_TEST, false),
        "two on one line"
    );
    assert!(
        hit("cat <<EOF; npm test\nbody", NPM_TEST, false),
        "unterminated: nothing hidden"
    );
    assert!(
        hit("echo \"<<EOF\"\nnpm test\nEOF", NPM_TEST, false),
        "<< inside quotes"
    );
    assert!(
        hit("cat <<< \"x\"\nnpm test", NPM_TEST, false),
        "here-string"
    );
    // the reader itself, for P1 (H3)
    let h = read_heredocs("cat <<'A' <<B\nx\nA\ny\nB\nls");
    assert_eq!(h.all, BTreeSet::from([1, 2, 3, 4]));
    assert_eq!(h.quoted, BTreeSet::from([1, 2]));
    assert_eq!(
        h.docs,
        vec![
            Doc {
                from: 1,
                to: 2,
                quoted: true
            },
            Doc {
                from: 3,
                to: 4,
                quoted: false
            }
        ]
    );
    for unsure in [
        "cat <<EOF\nx",
        "cat <<EOF $((1+2))\nx\nEOF",
        "cat <<$X\nx\n$X",
        "echo \"\ncat <<EOF\nx\nEOF",
    ] {
        assert_eq!(read_heredocs(unsure), Heredocs::default(), "{unsure:?}");
    }
    // a substitution in an unquoted body runs; in a quoted one it does not
    assert_eq!(
        strip_heredocs("cat <<EOF\na $(npm test) b\nEOF\nls"),
        "cat <<EOF\nnpm test\nls"
    );
    assert_eq!(
        strip_heredocs("cat <<'EOF'\na $(npm test) b\nEOF\nls"),
        "cat <<'EOF'\nls"
    );
}

/// wrappers.test.cjs:68 and wrappers-fix1.test.cjs:115.
#[test]
fn wrapper_heads() {
    assert!(
        hit("timeout 5 sleep 1", &[r"^timeout\b"], false),
        "a pattern on the wrapper itself"
    );
    for c in [
        "timeout -k 1 5 npm test",
        "nice -n 5 npm test",
        "sudo -H npm test",
        "sudo -D /tmp npm test",
        "watch -n 5 npm test",
        "flock l npm test",
        "taskset 0x1 npm test",
        "parallel npm test ::: a",
        r#"script -qc "npm test" /dev/null"#,
        r"find . -exec npm test {} \;",
        r#"iex "npm test""#,
        r#"cmd /c start "t" npm test"#,
        "timeout inf npm test",
    ] {
        assert!(hit(c, NPM_TEST, false), "{c}");
    }
    for c in [
        "echo timeout 5 npm test",
        r#"echo iex "npm test""#,
        "find . -name x",
        "watch -n 5 git status",
    ] {
        assert!(!hit(c, NPM_TEST, false), "{c}");
    }
}

/// env-wrapper-start.test.cjs:154, 190, 356, 390 (the heavy-matcher halves).
#[test]
fn env_wrapper_options() {
    for opt in [
        "",
        "-i ",
        "- ",
        "--ignore-environment ",
        "-u A ",
        "-iu A ",
        "--unset=A ",
        "--unset A ",
        "-C /x ",
        "--chdir=/x ",
        "FOO=1 ",
    ] {
        assert!(
            hit(&format!("env {opt}npm test"), NPM_TEST, false),
            "env {opt}npm test"
        );
    }
    assert!(!hit("env -i echo npm test", NPM_TEST, false));
    for c in [
        "env -uDATA npm test",
        "env -Ca npm test",
        "env -ua npm test",
        "env -uLC npm test",
        "env -uCUDA npm test",
        "env -u X npm test",
        "env -iu X npm test",
        "env -C /x npm test",
        "env -a x npm test",
        "env -iv npm test",
        "env -- npm test",
        "env -i -- npm test",
        "env FOO=1 -- npm test",
        "env -Snpm test",
        r#"env -S "npm test""#,
    ] {
        assert!(hit(c, NPM_TEST, false), "{c}");
    }
    assert!(
        !hit("env -iu npm test", NPM_TEST, false),
        "npm is the NAME to unset"
    );
}

/// heavy-forms.test.cjs:106: odd, broken and huge input never panics, is never heavy when
/// harmless, and is read within the hook's deadline (plan, section 4: 2 s).
#[test]
fn odd_and_huge_input() {
    let data: Value = serde_json::from_str(PARITY).unwrap();
    let heavy: Vec<String> = strings(&data["heavy"]);
    let heavy: Vec<&str> = heavy.iter().map(String::as_str).collect();
    let harmless = [
        "",
        " ",
        "\"",
        "$(",
        "<<",
        "cat <<",
        "bash <<EOF",
        "echo | xargs",
        "| | |",
        "$x =",
        "saps",
        "wsl",
        "eval",
        "env -S",
        "npx -c",
    ];
    for c in harmless {
        for ps in [false, true] {
            assert!(!hit(c, &heavy, ps), "{c:?}");
        }
    }
    assert!(!hit(&"a".repeat(5000), &heavy, false));
    // about 1 MiB each in a release build (128 KiB in a debug one): one long word, quotes, repeated
    // and distinct segments, heredoc operators, wrappers, lines
    let n = if cfg!(debug_assertions) {
        1 << 17
    } else {
        1 << 20
    };
    let rep = |s: &str| s.repeat(n / s.len());
    let huge = [
        rep("a"),
        rep("\""),
        rep("bash \""),
        rep("echo \"x\"; "),
        rep("cat <<EOF "),
        rep("timeout -k 1 ") + "npm test",
        rep("script -c "),
        rep("npm test\n"),
        rep("env -u A "),
        rep("x $("),
        rep("\\\n"),
        (0..n / 8).map(|i| format!("a{i} b;")).collect::<String>(),
        (0..n / 16)
            .map(|i| format!("FOO=1 timeout 5 nice npm{i} test | "))
            .collect::<String>(),
    ];
    // The limit catches superlinear blowup; debug builds under parallel tests are several times slower.
    const LIMIT_MS: u128 = if cfg!(debug_assertions) { 8000 } else { 2000 };
    let mut worst = 0;
    for c in &huge {
        for ps in [false, true] {
            let t = Instant::now();
            let _ = hit(c, &heavy, ps);
            let ms = t.elapsed().as_millis();
            worst = worst.max(ms);
            eprintln!("huge {} bytes {:?}.. ps={ps}: {ms} ms", c.len(), &c[..20]);
            assert!(ms < LIMIT_MS, "{} bytes {:?}..: {ms} ms", c.len(), &c[..20]);
        }
    }
    eprintln!("huge worst: {worst} ms (limit {LIMIT_MS} ms)");
}

#[test]
fn helpers_keep_the_js_meaning() {
    assert_eq!(head_path(r"C:\x\npm.cmd test"), "npm test");
    assert_eq!(head_path("npm.cmd.exe test"), "npm.cmd test");
    assert_eq!(head_path(".cmd test"), ".cmd test");
    assert_eq!(head_path("a=b c"), "a=b c");
    assert_eq!(base64("QUE=QUFB"), b"AA");
    assert_eq!(base64("QUFBQ"), b"AAA");
    assert_eq!(
        encoded_scripts("powershell -ec bgBwAG0AIAB0AGUAcwB0AA=="),
        vec!["npm test"]
    );
    assert_eq!(
        canonical("hc --on laptop run claude.exe").as_deref(),
        Some("hc run claude.exe")
    );
    assert_eq!(
        canonical("wezterm cli --prefer-mux spawn -- x").as_deref(),
        Some("wezterm cli spawn -- x")
    );
    assert_eq!(canonical("ls -la"), None);
    assert!(js_ws('\u{feff}') && !js_ws('\u{85}') && js_ws('\u{a0}'));
}
