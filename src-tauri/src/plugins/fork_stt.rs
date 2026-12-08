//! Fork：OpenRouter 與 Deepgram 語音轉錄。`transcription.rs` 只在請求與解析兩處呼叫這裡，
//! 讓與上游合併時的衝突範圍保持很小。

/// OpenRouter 的語音轉錄端點（OpenAI 相容，multipart）
pub const OPENROUTER_STT_URL: &str = "https://openrouter.ai/api/v1/audio/transcriptions";
/// Deepgram 預錄音訊端點（WAV 原始位元組當 body）
pub const DEEPGRAM_LISTEN_URL: &str = "https://api.deepgram.com/v1/listen";
pub const OPENROUTER_MODEL_PREFIX: &str = "openrouter:";
pub const DEEPGRAM_MODEL_PREFIX: &str = "deepgram:";
/// Deepgram keyterm：官方上限 100 個、合計 500 token；建議 20-50 個最重要的詞
const MAX_DEEPGRAM_KEYTERMS: usize = 50;
const MAX_DEEPGRAM_KEYTERM_CHARS: usize = 300;

/// 語音模型 id 的前綴決定服務：`openrouter:<slug>`、`deepgram:<model>`，其餘走 Groq。
/// 前綴後面是空的不算（與前端 isOpenRouterModelId／isDeepgramModelId 相同）。
#[derive(Debug, PartialEq, Clone, Copy)]
pub enum SttTarget<'a> {
    Groq(&'a str),
    OpenRouter(&'a str),
    Deepgram(&'a str),
}

pub fn stt_target(model: &str) -> SttTarget<'_> {
    match (
        model.strip_prefix(OPENROUTER_MODEL_PREFIX),
        model.strip_prefix(DEEPGRAM_MODEL_PREFIX),
    ) {
        (Some(slug), _) if !slug.is_empty() => SttTarget::OpenRouter(slug),
        (_, Some(name)) if !name.is_empty() => SttTarget::Deepgram(name),
        _ => SttTarget::Groq(model),
    }
}

/// multipart 服務（Groq／OpenRouter）的端點與 response_format。
/// OpenRouter 只有 OpenAI 相容供應商支援 verbose_json，一律用預設 json。
pub fn multipart_endpoint(
    target: SttTarget<'_>,
    groq_url: &'static str,
) -> (&'static str, &'static str) {
    match target {
        SttTarget::OpenRouter(_) => (OPENROUTER_STT_URL, "json"),
        _ => (groq_url, "verbose_json"),
    }
}

/// Deepgram 請求：WAV 當 body，參數放查詢字串，`Token` 驗證
pub fn deepgram_request(
    client: &reqwest::Client,
    model: &str,
    wav_data: Vec<u8>,
    api_key: &str,
    language: Option<&str>,
    term_list: Option<&[String]>,
) -> reqwest::RequestBuilder {
    client
        .post(DEEPGRAM_LISTEN_URL)
        .query(&deepgram_query(model, language, term_list))
        .header("Authorization", format!("Token {api_key}"))
        .header("Content-Type", "audio/wav")
        .body(wav_data)
}

/// Deepgram 查詢參數。`language` 為 None 時自動偵測。keyterm 只有 Nova-3 與 Flux 支援。
fn deepgram_query(
    model: &str,
    language: Option<&str>,
    term_list: Option<&[String]>,
) -> Vec<(&'static str, String)> {
    let mut query = vec![
        ("model", model.to_string()),
        ("smart_format", "true".to_string()),
        ("punctuate", "true".to_string()),
    ];
    match language {
        Some(lang) => query.push(("language", lang.to_string())),
        None => query.push(("detect_language", "true".to_string())),
    }
    if model.starts_with("nova-3") || model.starts_with("flux") {
        let mut total_chars = 0;
        let mut term_count = 0;
        for term in term_list.unwrap_or_default() {
            let term = term.trim();
            let chars = term.chars().count();
            if term.is_empty() || total_chars + chars > MAX_DEEPGRAM_KEYTERM_CHARS {
                continue;
            }
            total_chars += chars;
            term_count += 1;
            query.push(("keyterm", term.to_string()));
            if term_count == MAX_DEEPGRAM_KEYTERMS {
                break;
            }
        }
    }
    query
}

#[derive(serde::Deserialize)]
struct PlainTranscriptionResponse {
    text: String,
}

#[derive(serde::Deserialize)]
struct DeepgramResponse {
    results: DeepgramResults,
}

#[derive(serde::Deserialize)]
struct DeepgramResults {
    channels: Vec<DeepgramChannel>,
}

#[derive(serde::Deserialize)]
struct DeepgramChannel {
    alternatives: Vec<DeepgramAlternative>,
}

#[derive(serde::Deserialize)]
struct DeepgramAlternative {
    transcript: String,
}

/// OpenRouter／Deepgram 的回應轉成（文字, 無人聲機率）。Groq 不走這裡。
pub async fn parse_transcript(
    target: SttTarget<'_>,
    response: reqwest::Response,
) -> Result<(String, f64), String> {
    let text = match target {
        SttTarget::Deepgram(_) => parse_deepgram_transcript(
            response
                .json::<DeepgramResponse>()
                .await
                .map_err(|e| e.without_url().to_string())?,
        ),
        _ => response
            .json::<PlainTranscriptionResponse>()
            .await
            .map_err(|e| e.without_url().to_string())?
            .text
            .trim()
            .to_string(),
    };
    let no_speech_probability = no_speech_probability_from_text(&text);
    Ok((text, no_speech_probability))
}

fn is_cjk_char(c: char) -> bool {
    matches!(c as u32,
        0x3000..=0x303F // CJK 標點
        | 0x3040..=0x30FF // 平假名、片假名
        | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF
        | 0xF900..=0xFAFF
        | 0xFF00..=0xFFEF // 全形符號
        | 0x20000..=0x2FA1F)
}

/// Deepgram 的中日文結果在詞之間放空格（「今天 天氣 很 好」）；兩側都是中日文字或全形標點時移除。
/// 只移除半形空格：換行、Tab 與全形空格保留。韓文與英文的空格保留。
fn remove_spaces_between_cjk(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut result = String::with_capacity(text.len());
    let mut index = 0;
    while index < chars.len() {
        if chars[index] == ' ' {
            let run_end = chars[index..]
                .iter()
                .position(|ch| *ch != ' ')
                .map_or(chars.len(), |offset| index + offset);
            let before = result.chars().last();
            let after = chars.get(run_end).copied();
            let between_cjk =
                matches!((before, after), (Some(b), Some(a)) if is_cjk_char(b) && is_cjk_char(a));
            if !between_cjk {
                result.extend(&chars[index..run_end]);
            }
            index = run_end;
        } else {
            result.push(chars[index]);
            index += 1;
        }
    }
    result
}

fn parse_deepgram_transcript(json: DeepgramResponse) -> String {
    let transcript = json
        .results
        .channels
        .into_iter()
        .next()
        .and_then(|channel| channel.alternatives.into_iter().next())
        .map(|alternative| alternative.transcript)
        .unwrap_or_default();
    remove_spaces_between_cjk(transcript.trim())
}

/// 沒有 Whisper segments 的服務：有字就當有人聲（本機 Silero VAD 已先濾掉靜音）。
fn no_speech_probability_from_text(text: &str) -> f64 {
    if text.is_empty() {
        1.0
    } else {
        0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stt_target_routes_by_model_prefix() {
        assert_eq!(
            stt_target("whisper-large-v3"),
            SttTarget::Groq("whisper-large-v3")
        );
        assert_eq!(
            stt_target("openrouter:openai/whisper-large-v3"),
            SttTarget::OpenRouter("openai/whisper-large-v3")
        );
        assert_eq!(stt_target("deepgram:nova-3"), SttTarget::Deepgram("nova-3"));
        // 前綴後面空的：不當成 OpenRouter／Deepgram（與前端一致）
        assert_eq!(stt_target("openrouter:"), SttTarget::Groq("openrouter:"));
        assert_eq!(stt_target("deepgram:"), SttTarget::Groq("deepgram:"));
    }

    #[test]
    fn multipart_endpoint_by_target() {
        let groq = "https://groq.example/transcriptions";
        assert_eq!(
            multipart_endpoint(SttTarget::Groq("whisper-large-v3"), groq),
            (groq, "verbose_json")
        );
        assert_eq!(
            multipart_endpoint(SttTarget::OpenRouter("openai/whisper-large-v3"), groq),
            (OPENROUTER_STT_URL, "json")
        );
    }

    #[test]
    fn deepgram_request_uses_token_auth_and_raw_wav() {
        let client = reqwest::Client::new();
        let request = deepgram_request(
            &client,
            "nova-3",
            vec![1, 2, 3],
            "fake-key",
            Some("zh-TW"),
            None,
        )
        .build()
        .unwrap();
        assert_eq!(request.headers()["Authorization"], "Token fake-key");
        assert_eq!(request.headers()["Content-Type"], "audio/wav");
        assert_eq!(request.url().host_str(), Some("api.deepgram.com"));
        assert_eq!(request.url().path(), "/v1/listen");
        assert_eq!(
            request.body().and_then(|b| b.as_bytes()),
            Some(&[1u8, 2, 3][..])
        );
    }

    #[test]
    fn deepgram_query_sets_language_or_detection() {
        let with_language = deepgram_query("nova-3", Some("zh-TW"), None);
        assert!(with_language.contains(&("model", "nova-3".to_string())));
        assert!(with_language.contains(&("language", "zh-TW".to_string())));
        assert!(with_language.contains(&("smart_format", "true".to_string())));
        assert!(!with_language
            .iter()
            .any(|(key, _)| *key == "detect_language"));

        let auto = deepgram_query("nova-3", None, None);
        assert!(auto.contains(&("detect_language", "true".to_string())));
        assert!(!auto.iter().any(|(key, _)| *key == "language"));
    }

    #[test]
    fn deepgram_keyterms_only_for_nova3_and_capped() {
        let terms: Vec<String> = (0..80).map(|i| format!("詞{i}")).collect();
        let query = deepgram_query("nova-3", Some("zh-TW"), Some(&terms));
        let keyterms: Vec<&String> = query
            .iter()
            .filter(|(key, _)| *key == "keyterm")
            .map(|(_, value)| value)
            .collect();
        assert_eq!(keyterms.len(), MAX_DEEPGRAM_KEYTERMS);
        assert_eq!(keyterms[0], "詞0");

        let nova2 = deepgram_query("nova-2", Some("zh-TW"), Some(&terms));
        assert!(!nova2.iter().any(|(key, _)| *key == "keyterm"));

        let long_terms = vec![
            "長".repeat(MAX_DEEPGRAM_KEYTERM_CHARS),
            "短詞".to_string(),
            "  ".to_string(),
        ];
        let query = deepgram_query("nova-3", None, Some(&long_terms));
        let keyterms: Vec<&String> = query
            .iter()
            .filter(|(key, _)| *key == "keyterm")
            .map(|(_, value)| value)
            .collect();
        assert_eq!(keyterms, vec![&long_terms[0]]);
    }

    #[test]
    fn deepgram_transcript_parsing_removes_cjk_spaces() {
        let json: DeepgramResponse = serde_json::from_str(
            r#"{"metadata":{},"results":{"channels":[{"alternatives":[{"transcript":" 今天 天氣 很 好 ， 我們 去 SayIt app 吧 ","confidence":0.9}]}]}}"#,
        )
        .unwrap();
        assert_eq!(
            parse_deepgram_transcript(json),
            "今天天氣很好，我們去 SayIt app 吧"
        );

        let empty: DeepgramResponse =
            serde_json::from_str(r#"{"results":{"channels":[]}}"#).unwrap();
        assert_eq!(parse_deepgram_transcript(empty), "");
    }

    #[test]
    fn cjk_space_removal_keeps_korean_latin_and_line_breaks() {
        assert_eq!(remove_spaces_between_cjk("안녕 하세요"), "안녕 하세요");
        assert_eq!(remove_spaces_between_cjk("hello world"), "hello world");
        assert_eq!(remove_spaces_between_cjk("東京 に 行く"), "東京に行く");
        assert_eq!(remove_spaces_between_cjk("用 API 呼叫"), "用 API 呼叫");
        assert_eq!(
            remove_spaces_between_cjk("第一段。\n第二段。"),
            "第一段。\n第二段。"
        );
        assert_eq!(remove_spaces_between_cjk("甲\t乙"), "甲\t乙");
    }

    #[test]
    fn plain_text_providers_derive_no_speech_probability() {
        let json: PlainTranscriptionResponse =
            serde_json::from_str(r#"{"text":"你好","usage":{"seconds":1}}"#).unwrap();
        assert_eq!(json.text, "你好");
        assert_eq!(no_speech_probability_from_text("你好"), 0.0);
        assert_eq!(no_speech_probability_from_text(""), 1.0);
    }
}
