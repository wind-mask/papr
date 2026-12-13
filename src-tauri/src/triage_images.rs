//! Optional desktop triage thumbnails. Never send source URLs or original
//! files to the model. Reuse the public-only image proxy, without cookies.
use crate::{ai, db, error::AppError, models::TriageArticleInput, sanitize};
use base64::Engine as _;
use image::{codecs::jpeg::JpegEncoder, ImageFormat, ImageReader, Limits};
use rusqlite::Connection;
use std::{io::Cursor, time::Duration};

pub fn sources(
    conn: &Connection,
    cfg: &ai::AiConfig,
    batch: &[TriageArticleInput],
) -> Vec<(i64, String)> {
    let choice = db::get_setting(conn, "triage_images").ok().flatten();
    if !choice.is_some_and(|s| s == "both" || s == cfg.tier().as_str()) {
        return Vec::new();
    }
    batch
        .iter()
        .filter_map(|article| {
            let url = conn
                .query_row(
                    "SELECT COALESCE(NULLIF(extracted_html, ''), content_html), image_url
             FROM articles WHERE id = ?1",
                    [article.id],
                    |r| {
                        let html: Option<String> = r.get(0)?;
                        let cover: Option<String> = r.get(1)?;
                        Ok(html.as_deref().and_then(sanitize::first_image).or(cover))
                    },
                )
                .ok()??;
            Some((article.id, url))
        })
        .collect()
}

fn thumbnail(data: &[u8]) -> Option<String> {
    let mut reader = ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .ok()?;
    if !matches!(
        reader.format(),
        Some(ImageFormat::Jpeg | ImageFormat::Png | ImageFormat::WebP)
    ) {
        return None;
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(48 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    if image.width().min(image.height()) < 32 {
        return None;
    }
    let rgb = image.thumbnail(512, 512).to_rgb8();
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, 80)
        .encode_image(&rgb)
        .ok()?;
    Some(base64::engine::general_purpose::STANDARD.encode(jpeg))
}

pub async fn load(sources: Vec<(i64, String)>) -> Vec<ai::ArticleImage> {
    let mut images = Vec::new();
    for group in sources.chunks(3) {
        let mut jobs = tokio::task::JoinSet::new();
        for (id, url) in group.iter().cloned() {
            jobs.spawn(async move {
                let data = tokio::time::timeout(
                    Duration::from_secs(5),
                    crate::web_server::fetch_limited_image(&url, None, 5 * 1024 * 1024),
                )
                .await
                .ok()?
                .ok()?;
                let jpeg_base64 = tokio::task::spawn_blocking(move || thumbnail(&data))
                    .await
                    .ok()??;
                Some(ai::ArticleImage { id, jpeg_base64 })
            });
        }
        while let Some(result) = jobs.join_next().await {
            if let Ok(Some(image)) = result {
                images.push(image);
            }
        }
    }
    images
}

pub fn rejected(error: &AppError) -> bool {
    let msg = error.to_string().to_ascii_lowercase();
    msg.starts_with("ai api error 413")
        || (["400", "422"]
            .iter()
            .any(|code| msg.starts_with(&format!("ai api error {code}")))
            && ["image", "vision", "multimodal", "only supports text"]
                .iter()
                .any(|word| msg.contains(word)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_opted_in_slot_can_use_image_sources() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT);
               CREATE TABLE articles(id INTEGER, extracted_html TEXT, content_html TEXT, image_url TEXT);
               INSERT INTO articles VALUES(1, NULL, '<img src="https://example.com/body.jpg">', 'https://example.com/cover.jpg');
               INSERT INTO articles VALUES(2, NULL, NULL, 'https://example.com/cover.jpg');"#,
        ).unwrap();
        let config = |tier| {
            ai::AiConfig::new_for_tier(Some("ollama".into()), None, None, None, tier).unwrap()
        };
        let batch = [1, 2].map(|id| TriageArticleInput {
            folder_id: None,
            id,
            title: "Test".into(),
            feed_title: "Feed".into(),
            snippet: String::new(),
        });
        let fast = config(crate::models::AiTier::Fast);
        let strong = config(crate::models::AiTier::Strong);
        assert!(sources(&conn, &fast, &batch).is_empty());
        db::set_setting(&conn, "triage_images", "fast").unwrap();
        assert!(sources(&conn, &strong, &batch).is_empty());
        assert_eq!(
            sources(&conn, &fast, &batch),
            vec![
                (1, "https://example.com/body.jpg".to_string()),
                (2, "https://example.com/cover.jpg".to_string()),
            ]
        );
    }

    #[test]
    fn only_resized_jpegs_leave_the_client() {
        assert!(thumbnail(b"not an image").is_none());
        for width in [1, 960] {
            let input = image::RgbImage::new(width, 480);
            let mut png = Cursor::new(Vec::new());
            input.write_to(&mut png, ImageFormat::Png).unwrap();
            let result = thumbnail(png.get_ref());
            if width == 1 {
                assert!(result.is_none());
            } else {
                let bytes = base64::engine::general_purpose::STANDARD
                    .decode(result.unwrap())
                    .unwrap();
                assert_eq!(image::guess_format(&bytes).unwrap(), ImageFormat::Jpeg);
                let image = image::load_from_memory(&bytes).unwrap();
                assert_eq!((image.width(), image.height()), (512, 256));
            }
        }
        assert!(rejected(&AppError::other(
            "AI API error 400: no image support"
        )));
        assert!(!rejected(&AppError::other(
            "AI API error 401: image token invalid"
        )));
    }
}
