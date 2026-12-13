//! Reader-defined scoring criteria, inherited by nested folders.
use super::normalize_tag;
use crate::{
    db,
    error::{AppError, AppResult},
};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};

pub const KEY: &str = "triage_preferences";
pub const DEFAULT_PROMPT: &str = "Judge depth, originality and lasting value to a thoughtful reader. Ignore clickbait, ads and popularity.";
pub const ART_PROMPT: &str = "Evaluate the artwork for a visual collection. Judge composition, light, color, emotion, visual storytelling, originality and polish. Never penalize missing prose, fan art or an empty title. Ignore rankings, views and popularity. A competent but common piece is 4–6, a memorable piece 6–7.4 and exceptional work 7.5–10. Mention a specific visual detail. If no image is attached to an article, do not invent visual details or penalize a failed download.";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Preferences {
    pub prompt: String,
    pub folder_prompts: BTreeMap<i64, String>,
    pub semantic: bool,
    pub similarity: f64,
    pub aliases: String,
    pub learn_stars: bool,
    pub learn_tags: bool,
    pub learn_highlights: bool,
    pub learn_rescues: bool,
    pub learn_dismissals: bool,
    pub use_learned: bool,
    pub half_life_days: u32,
    pub strength: f64,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            prompt: String::new(),
            folder_prompts: BTreeMap::new(),
            semantic: true,
            similarity: 0.92,
            aliases: "二次元 = anime, アニメ, 动漫\ngalgame = gal game, 美少女游戏, ギャルゲー\n风景 = landscape, 自然风光, 風景\n插画 = illustration, イラスト, 插畫"
                .into(),
            learn_stars: true,
            learn_tags: true,
            learn_highlights: true,
            learn_rescues: true,
            learn_dismissals: true,
            use_learned: true,
            half_life_days: 60,
            strength: 1.0,
        }
    }
}

impl Preferences {
    pub fn load(conn: &Connection) -> AppResult<Self> {
        match db::get_setting(conn, KEY)? {
            None => Ok(Self::default()),
            Some(raw) => {
                serde_json::from_str(&raw).map_err(|_| AppError::code("triageBadPreferences"))
            }
        }
    }

    pub fn save(&self, conn: &Connection) -> AppResult<()> {
        if !(0.75..=1.0).contains(&self.similarity)
            || !(0.0..=2.0).contains(&self.strength)
            || !(1..=3650).contains(&self.half_life_days)
            || self.prompt.chars().count() > 4000
            || self
                .folder_prompts
                .values()
                .any(|s| s.chars().count() > 4000)
            || self.aliases.chars().count() > 8000
        {
            return Err(AppError::code("triageBadPreferences"));
        }
        self.alias_groups()?;
        for folder in self.folder_prompts.keys() {
            if !conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM folders WHERE id=?1)",
                [folder],
                |r| r.get::<_, bool>(0),
            )? {
                return Err(AppError::code("triageBadPreferences"));
            }
        }
        db::set_setting(
            conn,
            KEY,
            &serde_json::to_string(self).map_err(|_| AppError::code("triageBadPreferences"))?,
        )
    }

    pub fn alias_groups(&self) -> AppResult<HashMap<String, Vec<String>>> {
        let mut groups = HashMap::new();
        for line in self
            .aliases
            .lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let (key, rest) = line
                .split_once('=')
                .ok_or_else(|| AppError::code("triageBadAliases"))?;
            if key.trim().is_empty() || rest.contains('=') {
                return Err(AppError::code("triageBadAliases"));
            }
            let mut group = Vec::new();
            for word in std::iter::once(key).chain(rest.split([',', '，', '、'])) {
                if word.trim().chars().count() > 24 {
                    return Err(AppError::code("triageBadAliases"));
                }
                let (norm, _) =
                    normalize_tag(word).ok_or_else(|| AppError::code("triageBadAliases"))?;
                if !group.contains(&norm) {
                    group.push(norm);
                }
            }
            if group.len() < 2 {
                return Err(AppError::code("triageBadAliases"));
            }
            for word in &group {
                if groups.insert(word.clone(), group.clone()).is_some() {
                    return Err(AppError::code("triageBadAliases"));
                }
            }
        }
        Ok(groups)
    }
}

pub struct PromptRules {
    prefs: Preferences,
    parents: HashMap<i64, i64>,
}

impl PromptRules {
    pub fn load(conn: &Connection) -> AppResult<Self> {
        let prefs = Preferences::load(conn)?;
        let parents = conn
            .prepare("SELECT id, parent_id FROM folders WHERE parent_id IS NOT NULL")?
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(Self { prefs, parents })
    }

    pub fn criteria(&self, mut folder: Option<i64>) -> &str {
        let mut seen = HashSet::new();
        while let Some(id) = folder {
            if !seen.insert(id) {
                break;
            }
            if let Some(prompt) = self
                .prefs
                .folder_prompts
                .get(&id)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            {
                return prompt;
            }
            folder = self.parents.get(&id).copied();
        }
        if self.prefs.prompt.trim().is_empty() {
            DEFAULT_PROMPT
        } else {
            self.prefs.prompt.trim()
        }
    }
}
