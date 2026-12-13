//! OPML import/export — the portable subscription-list format every reader
//! supports, so users can migrate in from (and out to) Reeder, Feedly, etc.

use crate::db;
use crate::error::{AppError, AppResult};
use crate::ingestion::parse::detect_source_type;
use opml::{Head, Outline, OPML};
use std::collections::BTreeMap;

/// A subscription parsed out of an OPML file.
pub struct ImportedFeed {
    pub feed_url: String,
    pub title: String,
    pub folder_path: Vec<String>,
}

/// Parse an OPML document into a flat list of feeds with their folder paths.
///
/// The document is run through [`tidy`] first: real-world OPML exports (Readwise
/// Reader and many others) routinely emit bare `&` characters inside feed URLs
/// (`?type=etoc&feed=rss`) and titles (`Cell Death & Disease`) rather than the
/// well-formed `&amp;`. The `opml` crate's strict XML parser rejects the *entire*
/// document on the first such `&`, so without this step a single stray ampersand
/// anywhere silently fails the whole import.
pub fn parse(content: &str) -> AppResult<Vec<ImportedFeed>> {
    let doc = OPML::from_str(&tidy(content)).map_err(|e| AppError::Opml(e.to_string()))?;
    // Real-world OPML exports routinely repeat the same feed URL across
    // folders (NetNewsWire dumps its "Today" group, "All Articles", and
    // "Unread" views from the same source). Deduplicate by `xml_url` and
    // keep the first occurrence (preserves the user's original folder).
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut feeds = Vec::new();
    let mut path = Vec::new();
    for outline in &doc.body.outlines {
        collect(outline, &mut path, &mut feeds);
    }
    feeds.retain(|feed| seen.insert(feed.feed_url.clone()));
    Ok(feeds)
}

/// Escape bare `&` — those not already opening a valid XML entity — into `&amp;`,
/// so an otherwise non-well-formed real-world OPML file parses instead of being
/// rejected wholesale. A `&` that already begins a valid entity is left as-is, so
/// a correctly-escaped file round-trips unchanged (no `&amp;` → `&amp;amp;`).
fn tidy(content: &str) -> String {
    let mut out = String::with_capacity(content.len() + 32);
    for (idx, c) in content.char_indices() {
        if c == '&' && !starts_valid_entity(&content[idx + 1..]) {
            out.push_str("&amp;");
        } else {
            out.push(c);
        }
    }
    out
}

/// Does `rest` (the text immediately following a `&`) begin a valid XML entity
/// reference — a named entity (`amp;`/`lt;`/`gt;`/`quot;`/`apos;`) or a numeric
/// one (`#123;` / `#x1F;`)? Used by [`tidy`] to leave already-escaped `&` alone.
fn starts_valid_entity(rest: &str) -> bool {
    for name in ["amp;", "lt;", "gt;", "quot;", "apos;"] {
        if rest.starts_with(name) {
            return true;
        }
    }
    if let Some(after) = rest.strip_prefix('#') {
        let (body, hex) = match after.strip_prefix(['x', 'X']) {
            Some(b) => (b, true),
            None => (after, false),
        };
        if let Some(semi) = body.find(';') {
            return semi > 0
                && body[..semi].chars().all(|c| {
                    if hex {
                        c.is_ascii_hexdigit()
                    } else {
                        c.is_ascii_digit()
                    }
                });
        }
    }
    false
}

/// The human-facing label of an outline: its `text` attribute, falling back to
/// the `title` attribute. Many OPML exporters label folder/feed outlines with
/// only `title` (which the spec permits), leaving `text` empty.
///
/// Blank outlines are transparent, preserving the path of any named ancestors.
fn outline_label(outline: &Outline) -> Option<&str> {
    let label = if !outline.text.trim().is_empty() {
        Some(outline.text.as_str())
    } else {
        outline.title.as_deref()
    };
    label.filter(|t| !t.trim().is_empty())
}

fn collect(outline: &Outline, path: &mut Vec<String>, out: &mut Vec<ImportedFeed>) {
    let depth = path.len();
    let label = outline_label(outline);
    if let Some(url) = &outline.xml_url {
        out.push(ImportedFeed {
            feed_url: url.clone(),
            title: label.unwrap_or(url).to_string(),
            folder_path: path.clone(),
        });
    } else if let Some(name) = label {
        path.push(name.trim().to_owned());
    }
    for child in &outline.outlines {
        collect(child, path, out);
    }
    path.truncate(depth);
}

/// Bulk-insert import rows — the OPML import loop, shared by the desktop
/// command and the CLI. One transaction for the whole import (a mid-list
/// failure rolls back rather than leaving feeds and auto-created folders
/// partly imported); already-subscribed URLs are skipped.
///
/// `folder_id` overrides every row's folder (the folder picker selects by
/// id); when `None`, each row's folder path is resolved — creating it —
/// or the row lands ungrouped.
///
/// Returns `(added, skipped)`.
pub fn import_feeds(
    conn: &rusqlite::Connection,
    feeds: &[ImportedFeed],
    folder_id: Option<i64>,
) -> AppResult<(usize, usize)> {
    let tx = conn.unchecked_transaction()?;
    let mut added = 0;
    let mut skipped = 0;
    for feed in feeds {
        if db::find_feed_by_url(&tx, &feed.feed_url)?.is_some() {
            skipped += 1;
            continue;
        }
        let folder_id = match folder_id {
            Some(id) => Some(id),
            None => db::ensure_folder_path(&tx, &feed.folder_path)?,
        };
        let source_type = detect_source_type(&feed.feed_url);
        db::insert_feed(
            &tx,
            &feed.feed_url,
            None,
            &feed.title,
            None,
            source_type,
            folder_id,
        )?;
        added += 1;
    }
    tx.commit()?;
    Ok((added, skipped))
}

#[derive(Default)]
struct Group {
    feeds: Vec<Outline>,
    children: BTreeMap<String, Group>,
}

impl Group {
    fn into_outlines(mut self) -> Vec<Outline> {
        self.feeds
            .extend(self.children.into_iter().map(|(text, child)| Outline {
                text,
                outlines: child.into_outlines(),
                ..Outline::default()
            }));
        self.feeds
    }
}

/// Build one outline per shared path prefix, skipping empty URLs and blank labels.
pub fn build(feeds: &[(String, String, Vec<String>)]) -> AppResult<String> {
    let mut doc = OPML {
        head: Some(Head {
            title: Some("Papr Subscriptions".to_string()),
            ..Head::default()
        }),
        ..OPML::default()
    };

    let mut root = Group::default();
    for (title, url, path) in feeds {
        let url = url.trim();
        if url.is_empty() {
            continue;
        }
        let mut group = &mut root;
        for name in path.iter().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            group = group.children.entry(name.to_owned()).or_default();
        }
        group.feeds.push(Outline {
            text: title.clone(),
            xml_url: Some(url.to_owned()),
            r#type: Some("rss".to_string()),
            ..Outline::default()
        });
    }
    doc.body.outlines = root.into_outlines();

    doc.to_string().map_err(|e| AppError::Opml(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::{build, parse};

    #[test]
    fn parses_flat_feed_list() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Blog A" xmlUrl="https://a.example/feed.xml"/>
            <outline text="Blog B" xmlUrl="https://b.example/feed.xml"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert_eq!(feeds[0].title, "Blog A");
        assert_eq!(feeds[0].feed_url, "https://a.example/feed.xml");
        assert!(feeds[0].folder_path.is_empty());
    }

    #[test]
    fn parses_feeds_nested_in_a_folder() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text="Tech">
                <outline text="Feed 1" xmlUrl="https://1.example/f"/>
                <outline text="Feed 2" xmlUrl="https://2.example/f"/>
            </outline>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert!(feeds.iter().all(|f| f.folder_path == ["Tech"]));
    }

    #[test]
    fn folder_label_falls_back_to_title_attribute() {
        // A folder outline labelled only with `title` (no `text`) — common in
        // real-world exports. Its feeds must land in a folder named "News",
        // not a folder with an empty name.
        let xml = r#"<opml version="2.0"><head/><body>
            <outline title="News">
                <outline text="Feed" xmlUrl="https://n.example/f"/>
            </outline>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].folder_path, ["News"]);
    }

    #[test]
    fn feed_title_falls_back_to_title_then_url() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline title="Titled Feed" xmlUrl="https://t.example/f"/>
            <outline xmlUrl="https://u.example/f"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "Titled Feed");
        // No text and no title — the URL itself is the last-resort label.
        assert_eq!(feeds[1].title, "https://u.example/f");
    }

    #[test]
    fn nested_folder_import_export_preserves_paths_and_merges_shared_outlines() {
        let xml = r#"<opml version="2.0"><head/><body>
            <outline text=" Tech ">
                <outline text=" "><outline title="R&amp;D">
                    <outline text="A/B">
                        <outline text="One" xmlUrl="https://one.test/rss"/>
                        <outline text="Two" xmlUrl="https://two.test/rss"/>
                    </outline>
                </outline></outline>
                <outline text="Direct" xmlUrl="https://direct.test/rss"/>
            </outline>
            <outline text="Other"><outline text="A/B">
                <outline text="Three" xmlUrl="https://three.test/rss"/>
            </outline></outline>
            <outline text="Loose" xmlUrl="https://loose.test/rss"/>
        </body></opml>"#;
        let conn = crate::db::test_conn();
        let parsed = parse(xml).unwrap();
        assert_eq!(parsed[0].folder_path, ["Tech", "R&D", "A/B"]);
        assert_eq!(parsed[2].folder_path, ["Tech"]);
        assert_eq!(parsed[3].folder_path, ["Other", "A/B"]);
        assert!(parsed[4].folder_path.is_empty());
        assert_eq!(super::import_feeds(&conn, &parsed, None).unwrap(), (5, 0));
        assert_eq!(crate::db::list_folders(&conn).unwrap().len(), 5);
        let exported = build(&crate::db::feeds_for_export(&conn).unwrap()).unwrap();
        assert_eq!(exported.matches(r#"text="Tech""#).count(), 1);
        assert_eq!(exported.matches(r#"text="A/B""#).count(), 2);
        let round_trip = parse(&exported).unwrap();
        assert_eq!(round_trip.len(), parsed.len());
        for feed in parsed {
            let found = round_trip
                .iter()
                .find(|f| f.feed_url == feed.feed_url)
                .unwrap();
            assert_eq!(found.title, feed.title);
            assert_eq!(found.folder_path, feed.folder_path);
        }
    }

    #[test]
    fn too_deep_import_rolls_back_feeds_and_folders() {
        let conn = crate::db::test_conn();
        let mut feeds = parse(
            r#"<opml version="2.0"><head/><body>
            <outline text="Tech">
                <outline text="One" xmlUrl="https://one.test/rss"/>
                <outline text="Two" xmlUrl="https://two.test/rss"/>
            </outline>
        </body></opml>"#,
        )
        .unwrap();
        feeds[1].folder_path = vec!["deep".to_owned(); crate::db::MAX_FOLDER_DEPTH + 1];
        assert_eq!(
            super::import_feeds(&conn, &feeds, None)
                .unwrap_err()
                .code_str(),
            "folderMaxDepth"
        );
        assert!(crate::db::list_folders(&conn).unwrap().is_empty());
        assert!(crate::db::list_feeds(&conn).unwrap().is_empty());
    }

    #[test]
    fn build_round_trips_through_parse() {
        let input = vec![
            (
                "Folderless".to_string(),
                "https://x.example/f".to_string(),
                vec![],
            ),
            (
                "In Folder".to_string(),
                "https://y.example/f".to_string(),
                vec!["Tech".to_string()],
            ),
        ];
        let xml = build(&input).expect("build");
        let feeds = parse(&xml).expect("re-parse");
        assert_eq!(feeds.len(), 2);
        let folderless = feeds
            .iter()
            .find(|f| f.feed_url == "https://x.example/f")
            .expect("folderless feed");
        assert!(folderless.folder_path.is_empty());
        let foldered = feeds
            .iter()
            .find(|f| f.feed_url == "https://y.example/f")
            .expect("foldered feed");
        assert_eq!(foldered.title, "In Folder");
        assert_eq!(foldered.folder_path, ["Tech"]);
    }

    #[test]
    fn blank_folder_label_imports_feeds_as_ungrouped() {
        // A folder outline labelled with only whitespace must not carry that
        // blank name down to `db::create_folder` (which now rejects an empty
        // name and would abort the whole transactional import). Its feeds
        // import ungrouped instead.
        let xml = "<opml version=\"2.0\"><head/><body>\
            <outline text=\"   \">\
                <outline text=\"Feed\" xmlUrl=\"https://b.example/f\"/>\
            </outline>\
        </body></opml>";
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 1);
        assert!(
            feeds[0].folder_path.is_empty(),
            "a whitespace-only folder label must resolve to ungrouped"
        );
    }

    #[test]
    fn blank_feed_label_falls_back_to_url() {
        // A feed outline whose `text` is only whitespace is treated as
        // unlabelled — its URL is the last-resort title, not a blank string.
        let xml = "<opml version=\"2.0\"><head/><body>\
            <outline text=\"  \" xmlUrl=\"https://u.example/f\"/>\
        </body></opml>";
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "https://u.example/f");
    }

    #[test]
    fn parse_rejects_malformed_document() {
        assert!(parse("not opml at all").is_err());
    }

    #[test]
    fn bare_ampersands_are_tolerated() {
        // Real-world exports emit raw `&` in URLs and titles instead of `&amp;`.
        // A single one used to fail the whole document; the import must now
        // survive, with the `&` preserved in the decoded value.
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Cell Death & Disease" type="rss"
                     xmlUrl="https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=stm"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("a bare & must not fail the parse");
        assert_eq!(feeds.len(), 1);
        assert_eq!(feeds[0].title, "Cell Death & Disease");
        assert_eq!(
            feeds[0].feed_url,
            "https://www.science.org/action/showFeed?type=etoc&feed=rss&jc=stm"
        );
    }

    #[test]
    fn already_escaped_entities_round_trip() {
        // A correctly-escaped file must be left untouched: `&amp;` stays a single
        // `&` rather than being double-escaped into `&amp;amp;`.
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Tom &amp; Jerry &#39;90" xmlUrl="https://x.example/f?a=1&amp;b=2"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds[0].title, "Tom & Jerry '90");
        assert_eq!(feeds[0].feed_url, "https://x.example/f?a=1&b=2");
    }

    #[test]
    fn duplicate_feed_url_is_collapsed() {
        // NetNewsWire-style OPML exports repeat the same feed across
        // multiple folder views ("Today", "All Articles", "Unread").
        // The importer must collapse them by xml_url and keep the
        // first occurrence (preserving the user's original folder).
        let xml = r#"<opml version="1.0"><head/><body>
            <outline title="Today" xmlUrl="https://x.example/feed"/>
            <outline title="All Articles" xmlUrl="https://x.example/feed"/>
            <outline title="Other" xmlUrl="https://y.example/feed"/>
        </body></opml>"#;
        let feeds = parse(xml).expect("parse");
        assert_eq!(feeds.len(), 2);
        assert_eq!(feeds[0].feed_url, "https://x.example/feed");
        assert_eq!(feeds[0].title, "Today");
        assert_eq!(feeds[1].feed_url, "https://y.example/feed");
    }
}
