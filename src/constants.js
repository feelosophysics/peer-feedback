export const DB_NAME = "peer_feedback_temp_db";
// 3: 구간 분할용 저장소(active_chunks·extracted_notes)를 지우고 보관 녹음만 남김
export const DB_VERSION = 3;
export const STORE_KEPT_AUDIO = "kept_recordings"; // 사용자가 지울 때까지 보관하는 녹음
export const LEGACY_STORES = ["active_chunks", "extracted_notes"];

export const GATEWAY_BASE_URL_STORAGE = "peer_feedback_gateway_base_url";
export const GATEWAY_KEY_STORAGE = "peer_feedback_key_gateway";
export const TRANSCRIPT_BACKUP_STORAGE = "peer_feedback_transcript_backup_v1";
export const WEB_SPEECH_PREF_STORAGE = "peer_feedback_web_speech";
export const MISSION_PREF_STORAGE = "peer_feedback_mission";
export const MY_ROLE_PREF_STORAGE = "peer_feedback_my_role"; // 대화 돌아보기에서 고른 '나는 평가자/피평가자'

export const CHUNK_TIMESLICE_MS = 5000; // 5초마다 녹음 조각을 저장
export const AUDIO_BITRATE_BPS = 24000; // 24kbps 말소리 녹음 (1시간 약 11MB)

// Gemini에 녹음을 한 번에(인라인) 보낼 수 있는 원본 크기 상한. 요청 하나는 20MB까지이고 base64로 약 1.33배가 되므로 여유를 둔다.
export const GEMINI_INLINE_LIMIT_BYTES = 13 * 1024 * 1024;
export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const GEMINI_DEFAULT_BASE_URL = `https://${GEMINI_HOST}`;
// 자동: 기본 모델을 쓰고, 붐비거나(429·5xx) 없을 때만 예비 모델로 넘긴다.
export const GEMINI_DEFAULT_MODEL = "gemini-4-hydrogen";
export const GEMINI_BACKUP_MODEL = "gemini-3.8-flash";
// 그래도 안 되면 낮은 체급까지 차례로 내려간다(3.6 flash부터는 화자 구분이 덜 정확할 수 있음).
export const GEMINI_AUTO_MODELS = [GEMINI_DEFAULT_MODEL, GEMINI_BACKUP_MODEL, "gemini-3.6-flash", "gemini-3-flash-preview"];
export const GEMINI_AUTO_CHAIN_TEXT = GEMINI_AUTO_MODELS.slice(1).join(" → ");

// OpenAI 호환 게이트웨이 기본 CHAT 모델 카탈로그 (구형 2.5 이하 및 비-CHAT 제외)
export const GATEWAY_MODEL_CATALOG = [
  { id: "gemini-3-flash", label: "gemini-3-flash (Google · 0.5x · 대본 1순위)" },
  { id: "gemini-3.1-flash-lite", label: "gemini-3.1-flash-lite (Google · 0.5x · 경량)" },
  { id: "gpt-5.4-mini", label: "gpt-5.4-mini (OpenAI · 0.5x · 대본 가성비)" },
  { id: "claude-haiku-4", label: "claude-haiku-4 (Anthropic · 0.5x · 대본 가성비)" },
  { id: "gpt-5-mini", label: "gpt-5-mini (OpenAI · 0.5x · 대본 가성비)" },
  { id: "claude-sonnet-4", label: "claude-sonnet-4 (Anthropic · 1.0x · 한국어 피드백 추천)" },
  { id: "gpt-5.4", label: "gpt-5.4 (OpenAI · 1.0x · 대본 표준)" },
  { id: "gemini-3.1-pro", label: "gemini-3.1-pro (Google · 1.5x · 고정밀)" },
  { id: "claude-opus-4-7", label: "claude-opus-4-7 (Anthropic · 1.5x · 최고급)" },
  { id: "claude-opus-4-8", label: "claude-opus-4-8 (Anthropic · 1.5x · 최고급)" },
  { id: "gpt-5.5", label: "gpt-5.5 (OpenAI · 2.0x · 최고급)" }
];

// 동료평가 플랫폼의 피드백 입력란 글자 수 상한
export const DRAFT_CHAR_LIMIT = 2000;
