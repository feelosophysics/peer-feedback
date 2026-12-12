export const DB_NAME = "peer_feedback_temp_db";
// 4: 대화마다 내 관찰 기록(habit_records)을 따로 보관
export const DB_VERSION = 4;
export const STORE_KEPT_AUDIO = "kept_recordings"; // 사용자가 지울 때까지 보관하는 녹음
export const STORE_HABIT_RECORDS = "habit_records"; // 대화마다 나에 대한 관찰만(상대 발언·대본 전문 없음)
export const LEGACY_STORES = ["active_chunks", "extracted_notes"];

export const GATEWAY_BASE_URL_STORAGE = "peer_feedback_gateway_base_url";
export const GATEWAY_KEY_STORAGE = "peer_feedback_key_gateway";
export const TRANSCRIPT_BACKUP_STORAGE = "peer_feedback_transcript_backup_v1"; // 예전 형식(지우기만 함)
export const SESSION_BACKUP_STORAGE = "peer_feedback_session_v2"; // 조각별 받아적기 진행 상태
export const WEB_SPEECH_PREF_STORAGE = "peer_feedback_web_speech";
export const MISSION_PREF_STORAGE = "peer_feedback_mission";
export const MY_ROLE_PREF_STORAGE = "peer_feedback_my_role"; // 대화 돌아보기에서 고른 '나는 평가자/피평가자'
export const MODEL_SKIP_STORAGE = "peer_feedback_model_skip_v1"; // 하루 한도에 걸렸거나 없는 모델을 건너뛰는 기억

export const CHUNK_TIMESLICE_MS = 5000; // 5초마다 녹음 조각을 저장
export const AUDIO_BITRATE_BPS = 24000; // 24kbps 말소리 녹음 (1시간 약 11MB)

// 긴 녹음은 이 길이마다 독립된 파일(조각)로 나눠 받아적는다. 받아적기 전용 모델은 화자 분리를 켜면 요청당 15분까지라,
// 녹음 조각(길이+겹침 = 14분)과 불러온 파일의 마지막 조각(길이+겹침×2 = 14분 30초) 모두 15분 안에 들게 정했다.
export const SEGMENT_SECONDS = 13 * 60 + 30;
// 다음 조각은 이만큼 일찍 시작해 경계를 두 조각이 함께 담는다(잘린 발언 보존·화자 라벨 잇기용).
// 겹친 구간에서 두 사람이 모두 말해야 라벨을 확실히 이을 수 있어 넉넉히 둔다.
export const SEGMENT_OVERLAP_SECONDS = 30;
// 다음 조각을 받아적을 때 글로 넘겨줄 앞 조각의 마지막 줄 수
export const SEGMENT_CONTEXT_LINES = 10;

// Gemini에 녹음을 한 번에(인라인) 보낼 수 있는 원본 크기 상한. 요청 하나는 20MB까지이고 base64로 약 1.33배가 되므로 여유를 둔다.
export const GEMINI_INLINE_LIMIT_BYTES = 13 * 1024 * 1024;
export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const GEMINI_DEFAULT_BASE_URL = `https://${GEMINI_HOST}`;
// 작업마다 최신 모델부터 쓴다. 붐비면 같은 모델로 기다렸다 다시 보내고, 하루 한도에 걸렸거나 없는 모델만 건너뛴다.
// 받아적기 순서는 전용 모델(TRANSCRIBE_MODEL)이 실패했을 때 쓰는 대체 순서다. 초안·분석의 1순위(Hydrogen)는 하루 한도를 아끼려고 맨 뒤에 둔다.
export const GEMINI_TRANSCRIBE_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview", "gemini-4-hydrogen"];
export const GEMINI_ANALYSIS_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3.5-flash-lite"];
// 모델마다 정해 두는 생각(thinking) 수준. 적지 않은 모델은 모델 기본값을 쓴다.
// Hydrogen은 기본이 high라 초안·분석이 오래 걸려 medium으로 낮춘다(3.8·3.6은 기본이 medium).
export const GEMINI_THINKING_LEVELS = { "gemini-4-hydrogen": "medium" };
// 무료 등급의 분당 요청 한도(모델당 5회)를 넘지 않도록 같은 모델 호출 사이에 두는 간격
export const GEMINI_MIN_CALL_GAP_MS = 12500;
// 받아적기 전용 모델. 화자와 단어 시각을 소리에서 재어 준다. 실패하면 위 받아적기 모델 순서로 넘어간다.
export const TRANSCRIBE_MODEL = "gemini-transcribe-1";
// 받아적기 전용 모델 호출 사이 간격(무료 등급 분당 30회)
export const TRANSCRIBE_MIN_CALL_GAP_MS = 2100;
// 붐빔(503)·분당 한도(429)일 때 같은 모델로 다시 보내기 전 기다리는 시간. 다 실패하면 일반 모델로 받아적는다.
export const TRANSCRIBE_RETRY_DELAYS_MS = [10000, 20000, 40000];
// 받아적기 전용 모델이 연달아 실패하면 이 시간 동안은 바로 일반 모델로 받아적는다(조각마다 기다리지 않게).
export const TRANSCRIBE_COOLDOWN_MS = 5 * 60 * 1000;
// 조각을 동시에 받아적는 수. 조각 하나가 약 2만 토큰이라 분당 10만 토큰 한도 안에 들게 둘로 둔다.
export const TRANSCRIBE_CONCURRENCY = 2;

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
