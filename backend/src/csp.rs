//! Endurecimiento S4 (decision D4): Content-Security-Policy `script-src`
//! without `'unsafe-inline'`.
//!
//! The frontend is a Next.js static export: every page ships inline
//! `<script>` blocks (the theme/FOUC guard, the Turbopack chunk registry and
//! the `__next_f` flight-data pushes). None of them is created at runtime, so
//! their bodies are fixed at build time and can be allow-listed by hash: the
//! server scans `STATIC_DIR` once at startup, hashes every inline script body
//! and emits one `'sha256-...'` source per distinct body. External scripts
//! (`<script src=...>`) stay covered by `'self'`.
//!
//! The scan is deliberately forgiving: a missing or unreadable directory, a
//! file that disappears mid-scan or an oversized HTML file logs a warning and
//! is skipped. Serving the app with a narrower policy is never a reason to
//! abort startup.

use std::collections::BTreeSet;
use std::path::Path;

use base64::{engine::general_purpose::STANDARD, Engine as _};
use sha2::{Digest, Sha256};

/// HTML files larger than this are ignored by the scan. The exported pages
/// are tens of KB; a multi-megabyte "html" file is either not an exported page
/// or an attack on the startup path, and hashing it gains nothing.
const MAX_HTML_BYTES: u64 = 5 * 1024 * 1024;
/// Hard cap on the number of distinct hashes returned (and emitted in the
/// header). The current export needs 16; the cap keeps a pathological
/// `STATIC_DIR` from producing an unbounded header or startup work.
const MAX_HASHES: usize = 256;
/// Hard cap on the number of HTML files visited by one scan.
const MAX_FILES: usize = 10_000;

/// Return the deduplicated `sha256-<base64>` sources for every inline
/// `<script>` found in the `*.html` files under `dir`, recursively.
///
/// The list is sorted, so the emitted policy is stable across restarts. A
/// missing or unreadable directory yields an empty list plus a
/// `tracing::warn!`; it never panics.
pub fn script_hashes_from_dir(dir: &Path) -> Vec<String> {
    let mut files = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        if files.len() >= MAX_FILES {
            tracing::warn!(
                limit = MAX_FILES,
                "csp: html file cap reached; ignoring the rest of the static dir"
            );
            break;
        }
        let entries = match std::fs::read_dir(&current) {
            Ok(entries) => entries,
            Err(error) => {
                tracing::warn!(
                    dir = %current.display(),
                    %error,
                    "csp: cannot read directory; skipping it"
                );
                continue;
            }
        };
        for entry in entries {
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) => {
                    tracing::warn!(
                        dir = %current.display(),
                        %error,
                        "csp: cannot read directory entry; skipping it"
                    );
                    continue;
                }
            };
            let path = entry.path();
            match entry.file_type() {
                // Symlinks are not followed: the export has none, and following
                // them would let a link cycle spin the startup scan.
                Ok(file_type) if file_type.is_dir() => stack.push(path),
                Ok(file_type) if file_type.is_file() && is_html(&path) => files.push(path),
                Ok(_) => {}
                Err(error) => {
                    tracing::warn!(
                        path = %path.display(),
                        %error,
                        "csp: cannot stat path; skipping it"
                    );
                }
            }
            if files.len() >= MAX_FILES {
                break;
            }
        }
    }

    // Sorted so a directory-entry order change never reorders the policy.
    files.sort();
    let mut hashes = BTreeSet::new();
    'files: for file in files {
        let metadata = match std::fs::metadata(&file) {
            Ok(metadata) => metadata,
            Err(error) => {
                tracing::warn!(
                    path = %file.display(),
                    %error,
                    "csp: cannot stat html file; skipping it"
                );
                continue;
            }
        };
        if metadata.len() > MAX_HTML_BYTES {
            tracing::warn!(
                path = %file.display(),
                bytes = metadata.len(),
                limit = MAX_HTML_BYTES,
                "csp: html file over the size bound; skipping it"
            );
            continue;
        }
        let html = match std::fs::read(&file) {
            Ok(html) => html,
            Err(error) => {
                tracing::warn!(
                    path = %file.display(),
                    %error,
                    "csp: cannot read html file; skipping it"
                );
                continue;
            }
        };
        for body in inline_script_bodies(&html) {
            let digest = Sha256::digest(body);
            hashes.insert(format!("sha256-{}", STANDARD.encode(digest)));
            if hashes.len() >= MAX_HASHES {
                tracing::warn!(
                    limit = MAX_HASHES,
                    "csp: inline-script hash cap reached; ignoring the rest"
                );
                break 'files;
            }
        }
    }
    hashes.into_iter().collect()
}

/// Build the full Content-Security-Policy, with `script_hashes` appended to
/// `script-src` as `'sha256-...'` sources. This is the single place the
/// policy string is assembled; `style-src` keeps `'unsafe-inline'` because
/// React and recharts still write inline `style` attributes at runtime.
///
/// Media extension (S2/S4): `img-src` and `media-src` allow the exact remote
/// media hosts used by the catalog/manual media (`raw.githubusercontent.com`,
/// `cdn.jsdelivr.net`, `upload.wikimedia.org`), and `frame-src` allows only
/// the YouTube privacy-enhanced embed origin (`www.youtube-nocookie.com`).
/// `script-src` stays strict (no `'unsafe-inline'`, no `'unsafe-eval'`),
/// `connect-src` stays `'self'`, and no wildcard source is emitted.
pub fn content_security_policy(script_hashes: &[String]) -> String {
    let mut script_src = String::from("script-src 'self'");
    for hash in script_hashes {
        script_src.push_str(" '");
        script_src.push_str(hash);
        script_src.push('\'');
    }
    format!(
        "default-src 'self'; {script_src}; style-src 'self' 'unsafe-inline'; \
         img-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org; \
         font-src 'self' data:; connect-src 'self'; \
         media-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org; \
         frame-src https://www.youtube-nocookie.com; object-src 'none'; \
         base-uri 'self'; form-action 'self'; frame-ancestors 'none'"
    )
}

/// Case-insensitive `*.html` check (the export uses lowercase).
fn is_html(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("html"))
}

/// Every inline `<script ...>body</script>` body in `html`, in document order.
///
/// `<script src=...>` elements are skipped: their payload is external and
/// covered by `'self'`. Bodies are returned as raw byte slices, exactly as the
/// browser would hash them (no trimming, no entity decoding).
fn inline_script_bodies(html: &[u8]) -> Vec<&[u8]> {
    let mut bodies = Vec::new();
    let mut cursor = 0;
    while let Some(start) = find_ascii_case_insensitive(html, cursor, b"<script") {
        let after_name = start + b"<script".len();
        // `<scriptfoo` is not a script tag: require a boundary after the name.
        match html.get(after_name) {
            Some(byte) if byte.is_ascii_whitespace() || *byte == b'>' || *byte == b'/' => {}
            _ => {
                cursor = after_name;
                continue;
            }
        }
        let Some(tag_end) = tag_end(html, after_name) else {
            break;
        };
        let attributes = &html[after_name..tag_end];
        let body_start = tag_end + 1;
        let Some(close) = find_ascii_case_insensitive(html, body_start, b"</script") else {
            break;
        };
        if !has_src_attribute(attributes) && close >= body_start {
            bodies.push(&html[body_start..close]);
        }
        cursor = close + b"</script".len();
        // Step over the `>` of the closing tag (and any stray whitespace).
        if let Some(offset) = html[cursor..].iter().position(|byte| *byte == b'>') {
            cursor += offset + 1;
        }
    }
    bodies
}

/// Whether an opening tag's attribute list declares `src` (any case, quoted or
/// unquoted). `data-src` and friends are not `src`.
fn has_src_attribute(attributes: &[u8]) -> bool {
    let mut index = 0;
    while index < attributes.len() {
        while index < attributes.len() && attributes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index >= attributes.len() {
            break;
        }
        if attributes[index] == b'/' {
            index += 1;
            continue;
        }
        let name_start = index;
        while index < attributes.len()
            && !attributes[index].is_ascii_whitespace()
            && attributes[index] != b'='
            && attributes[index] != b'/'
        {
            index += 1;
        }
        if attributes[name_start..index].eq_ignore_ascii_case(b"src") {
            return true;
        }
        while index < attributes.len() && attributes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < attributes.len() && attributes[index] == b'=' {
            index += 1;
            while index < attributes.len() && attributes[index].is_ascii_whitespace() {
                index += 1;
            }
            if index < attributes.len() && (attributes[index] == b'"' || attributes[index] == b'\'')
            {
                let quote = attributes[index];
                index += 1;
                while index < attributes.len() && attributes[index] != quote {
                    index += 1;
                }
                if index < attributes.len() {
                    index += 1;
                }
            } else {
                while index < attributes.len() && !attributes[index].is_ascii_whitespace() {
                    index += 1;
                }
            }
        }
    }
    false
}

/// Byte index of the `>` closing an opening tag, ignoring quoted `>` values.
fn tag_end(html: &[u8], from: usize) -> Option<usize> {
    let mut quote = None;
    let mut index = from;
    while index < html.len() {
        let byte = html[index];
        match quote {
            Some(open) => {
                if byte == open {
                    quote = None;
                }
            }
            None => match byte {
                b'"' | b'\'' => quote = Some(byte),
                b'>' => return Some(index),
                _ => {}
            },
        }
        index += 1;
    }
    None
}

fn find_ascii_case_insensitive(haystack: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || haystack.len() < needle.len() {
        return None;
    }
    let last_start = haystack.len() - needle.len();
    (from..=last_start)
        .find(|&start| haystack[start..start + needle.len()].eq_ignore_ascii_case(needle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// Independent vectors, computed with
    /// `printf '%s' '<body>' | openssl dgst -sha256 -binary | openssl base64 -A`
    /// so the test cannot agree with a broken implementation by construction.
    const HASH_VECTOR_BODY: &str = r#"console.log("hash-vector")"#;
    const HASH_VECTOR: &str = "ljXDRKVMtEq88xApP6fJfoT6a3iweIIh8E0flGcx608=";
    const NESTED_BODY: &str = "if (window) { init(); }";
    const NESTED_HASH: &str = "xb2tzbVqY7t/Wl919Nzoawv2C9vzVbox3E0pj5B87wk=";

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            let path = std::env::temp_dir().join(format!("csp-{tag}-{}", uuid::Uuid::new_v4()));
            fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }

        fn path(&self) -> &Path {
            &self.0
        }

        fn write(&self, relative: &str, contents: &str) {
            let path = self.0.join(relative);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).expect("temp parent dir");
            }
            fs::write(path, contents).expect("temp file");
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// An inline script in a nested page is hashed; a `<script src=...>` element
    /// (with or without other attributes) contributes no hash, and repeated
    /// identical bodies are deduplicated.
    #[test]
    fn scans_nested_inline_scripts_and_ignores_external_ones() {
        let dir = TempDir::new("nested");
        dir.write(
            "index.html",
            r#"<!doctype html><html><head>
               <script>console.log("hash-vector")</script>
               <script src="/_next/static/chunks/a.js" async=""></script>
               <script defer src="b.js"></script>
               <script src="data-src.js" data-src="not-a-src"></script>
               </head><body></body></html>"#,
        );
        dir.write(
            "dashboard/nested/index.html",
            &format!("<html><head><script>{NESTED_BODY}</script></head></html>"),
        );
        dir.write(
            "login/index.html",
            &format!("<html><head><script>{NESTED_BODY}</script></head></html>"),
        );
        dir.write("dashboard/notes.txt", "<script>ignored()</script>");

        assert_eq!(
            script_hashes_from_dir(dir.path()),
            vec![
                format!("sha256-{HASH_VECTOR}"),
                format!("sha256-{NESTED_HASH}"),
            ]
        );
    }

    /// The digest is SHA-256 over the raw body bytes, base64-encoded with
    /// standard (not URL-safe) alphabet and padding, matching the independent
    /// OpenSSL vector.
    #[test]
    fn known_vector_matches_independent_openssl_digest() {
        let dir = TempDir::new("vector");
        dir.write(
            "index.html",
            &format!("<html><body><script>{HASH_VECTOR_BODY}</script></body></html>"),
        );

        assert_eq!(
            script_hashes_from_dir(dir.path()),
            vec![format!("sha256-{HASH_VECTOR}")]
        );
    }

    /// The policy carries each hash as a quoted source and drops
    /// `'unsafe-inline'` from `script-src` only; `style-src` keeps it.
    #[test]
    fn policy_appends_hashes_and_keeps_style_inline() {
        let hashes = vec![format!("sha256-{HASH_VECTOR}")];
        let policy = content_security_policy(&hashes);

        assert!(
            policy.contains(&format!("script-src 'self' 'sha256-{HASH_VECTOR}'")),
            "hash missing from script-src: {policy}"
        );
        let script_src = policy
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("script-src "))
            .expect("script-src directive");
        assert!(
            !script_src.contains("'unsafe-inline'"),
            "script-src must not allow inline: {script_src}"
        );
        assert!(
            policy.contains("style-src 'self' 'unsafe-inline'"),
            "style-src must keep its current value: {policy}"
        );
        assert_eq!(
            policy.matches(';').count(),
            11,
            "the policy keeps exactly twelve directives: {policy}"
        );
    }

    /// Media extension: exact hosts are allowed for images/media/YouTube embeds
    /// while scripts/connections stay strict and no wildcard source is emitted.
    #[test]
    fn policy_allows_exact_media_hosts_and_youtube_nocookie_frame() {
        let policy = content_security_policy(&[]);
        for directive in [
            "img-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org",
            "media-src 'self' data: blob: https://raw.githubusercontent.com https://cdn.jsdelivr.net https://upload.wikimedia.org",
            "frame-src https://www.youtube-nocookie.com",
        ] {
            assert!(policy.contains(directive), "missing {directive}: {policy}");
        }
        assert!(policy.contains("connect-src 'self'"), "{policy}");
        assert!(policy.contains("script-src 'self'"), "{policy}");
        assert!(!policy.contains('*'), "no wildcard sources: {policy}");
        assert!(!policy.contains("frame-src https://www.youtube.com"), "{policy}");
        assert!(!policy.contains("unsafe-eval"), "{policy}");
    }

    /// Without hashes, `script-src` is just `'self'` (STATIC_DIR unset).
    #[test]
    fn policy_without_hashes_is_self_only() {
        let policy = content_security_policy(&[]);
        assert!(policy.contains("script-src 'self';"), "{policy}");
        assert!(!policy.contains("sha256-"), "{policy}");
    }

    /// A missing directory (and a path that is a file, not a directory) yields
    /// no hashes and no panic: startup continues with the narrower policy.
    #[test]
    fn missing_or_unreadable_directory_is_empty_and_does_not_panic() {
        let missing = std::env::temp_dir().join(format!("csp-missing-{}", uuid::Uuid::new_v4()));
        assert!(script_hashes_from_dir(&missing).is_empty());

        let dir = TempDir::new("file-as-dir");
        dir.write("not-a-dir.html", "<script>ignored()</script>");
        assert!(script_hashes_from_dir(&dir.path().join("not-a-dir.html")).is_empty());
    }

    /// HTML files above the 5 MiB bound are skipped instead of being read.
    #[test]
    fn oversized_html_file_is_ignored() {
        let dir = TempDir::new("oversized");
        let mut body = String::from("<html><script>ignored()</script>");
        body.push_str(&" ".repeat(MAX_HTML_BYTES as usize));
        body.push_str("</html>");
        dir.write("index.html", &body);

        assert!(script_hashes_from_dir(dir.path()).is_empty());
    }
}
