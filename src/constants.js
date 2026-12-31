export const DB_NAME = "peer_feedback_temp_db";
// 5: 내 분석 기록(habit_records)을 없애고 남은 기록을 지운다
export const DB_VERSION = 5;
export const STORE_KEPT_AUDIO = "kept_recordings"; // 지금 대화의 녹음(파기하거나 만료될 때까지)
export const LEGACY_STORES = ["active_chunks", "extracted_notes", "habit_records"];

// 예전 버전이 남긴 저장값. 시작할 때 지우기만 한다(게이트웨이 설정, 기억해 둔 키, Chrome 받아적기 설정, 돌아보기의 '나는' 역할, 예전 대본 백업).
export const LEGACY_LOCAL_KEYS = ["peer_feedback_gateway_base_url", "peer_feedback_key_gateway", "peer_feedback_web_speech", "peer_feedback_my_role", "peer_feedback_transcript_backup_v1"];
export const SESSION_BACKUP_STORAGE = "peer_feedback_session_v2"; // 조각별 받아적기 진행 상태
// 공용 PC라 대화 데이터에도 키와 같은 보관 기한을 둔다: { lastActiveAt, endedAt }
export const DATA_LEASE_STORAGE = "peer_feedback_data_lease_v1";
export const MEMO_STORAGE = "peer_feedback_memo_v1"; // 메모장: { text, use, stamp, touchedAt }
export const PROMPT_EDIT_STORAGE = "peer_feedback_prompt_edit_v1"; // 고친 지시: { edits: { tone, rules, example }, touchedAt }
export const MISSION_PREF_STORAGE = "peer_feedback_mission";
export const OCEAN_STORAGE = "peer_feedback_ocean_v1"; // 항해 배경: { theme, moving }
export const MODEL_SKIP_STORAGE = "peer_feedback_model_skip_v1"; // 하루 한도에 걸렸거나 없는 모델을 건너뛰는 기억
// 모두 지운 뒤 페이지를 새로 열 때 한 번 보여 줄 알림(sessionStorage): { message, level }
export const FLASH_STORAGE = "peer_feedback_flash_v1";

// 사용 횟수를 세는 Firebase Realtime Database 주소(비밀값 아님, 접근은 규칙이 막는다). 비우면 세지도 보여 주지도 않는다.
export const USAGE_DB_URL = "https://peer-feedback-log-default-rtdb.asia-southeast1.firebasedatabase.app";
export const USAGE_MIN_RECORDING_SEC = 60; // 잘못 눌렀거나 시험 삼아 한 짧은 녹음은 세지 않는다
// 하루에 셀 수 있는 최대 횟수. 막는 것은 저장하는 쪽 규칙(firebase/database.rules.json)이라 바꿀 때 두 곳을 함께 고친다.
export const USAGE_DAILY_CAP = 100;

// 방명록. 막는 것은 저장하는 쪽 규칙(firebase/database.rules.json)이라 바꿀 때 두 곳을 함께 고친다.
export const GUESTBOOK_SLOTS = 20; // 한꺼번에 올릴 수 있는 글 수
export const GUESTBOOK_SLOT_MS = 18 * 60 * 1000; // 찬 자리가 하나씩 비는 간격(하루 약 100개)
export const GUESTBOOK_TEXT_MAX = 200;
// 이모지 [저장할 이름, 모양, 읽어 줄 이름]. 순서대로 보인다.
export const GUESTBOOK_EMOJI = [
  ["laugh", "😂", "웃겨요"],
  ["heart", "❤️", "좋아요"],
  ["up", "👍", "최고예요"],
  ["sad", "😢", "슬퍼요"],
  ["wave", "🌊", "파도"],
  ["whale", "🐳", "고래"],
  ["anchor", "⚓", "닻"]
];
export const GUESTBOOK_EMOJI_SLOTS = 100; // 방명록 전체에서 한꺼번에 누를 수 있는 횟수
export const GUESTBOOK_EMOJI_SLOT_MS = 60 * 1000; // 찬 횟수가 하나씩 비는 간격
export const GUESTBOOK_EMOJI_PER_POST = 10; // 한 사람이 글 하나에 누를 수 있는 횟수(일곱 가지 합계). 로그인이 없어 화면에서만 막는다.

export const CHUNK_TIMESLICE_MS = 5000; // 5초마다 녹음 조각을 저장
export const AUDIO_BITRATE_BPS = 24000; // 24kbps 말소리 녹음 (1시간 약 11MB)
// 녹음 상한: 여러 사람이 쓰는 PC에서 끄는 걸 잊은 녹음이 계속 돌지 않게, 이만큼 녹음하면 저절로 끝내고 정리한다.
// 키·대화 데이터를 두는 최대 시간(5시간)과 맞췄다. 끝나기 RECORDING_CAP_WARN_SEC 전부터 녹음 화면에 미리 알린다.
export const MAX_RECORDING_SEC = 5 * 60 * 60;
export const RECORDING_CAP_WARN_SEC = 10 * 60;
// 일시정지 상한: 일시정지 중에는 녹음 시간이 흐르지 않아 위 상한에도, 키·데이터 기한에도 걸리지 않는다.
// 멈춰 둔 채 자리를 뜬 녹음이 다음 사람에게 넘어가지 않게, 이만큼 이어지면 저절로 끝내고 정리한다. 쉬었다 이어 녹음하는 긴 평가를 끊지 않게 넉넉히 2시간으로 둔다.
export const MAX_PAUSE_MS = 2 * 60 * 60 * 1000;

// 긴 녹음은 이 길이마다 독립된 파일(조각)로 나눠 받아적는다. 받아적기 전용 모델은 화자 분리를 켜면 요청당 15분까지라,
// 녹음 조각(길이+겹침 = 14분)이 15분 안에 들고 녹음기 시각 오차에도 여유가 남게 정했다.
export const SEGMENT_SECONDS = 12 * 60;
// 다음 조각은 이만큼 일찍 시작해 경계를 두 조각이 함께 담는다(잘린 발언 보존·화자 라벨 잇기용).
// 겹친 구간에서 말한 사람만 라벨을 확실히 이을 수 있어 넉넉히 둔다(30초면 팀 미션에서 조용했던 사람의 번호가 자주 새로 붙었다).
export const SEGMENT_OVERLAP_SECONDS = 2 * 60;
// 다음 조각을 받아적을 때 글로 넘겨줄 앞 조각의 마지막 줄 수
export const SEGMENT_CONTEXT_LINES = 10;

// Gemini에 녹음을 한 번에(인라인) 보낼 수 있는 원본 크기 상한. 요청 하나는 20MB까지이고 base64로 약 1.33배가 되므로 여유를 둔다.
export const GEMINI_INLINE_LIMIT_BYTES = 13 * 1024 * 1024;
export const GEMINI_HOST = "generativelanguage.googleapis.com";
export const GEMINI_DEFAULT_BASE_URL = `https://${GEMINI_HOST}`;
// 작업마다 최신 모델부터 쓴다. 붐비면 같은 모델로 기다렸다 다시 보내고, 하루 한도에 걸렸거나 없는 모델만 건너뛴다.
// 받아적기 순서는 전용 모델(TRANSCRIBE_MODEL)이 실패했을 때 쓰는 대체 순서다. 초안·분석의 1순위(Hydrogen)는 하루 한도를 아끼려고 맨 뒤에 둔다.
export const GEMINI_TRANSCRIBE_MODELS = ["gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview", "gemini-4-hydrogen"];
// 초안·분석: 앞의 GEMINI_ANALYSIS_TOGETHER개(Hydrogen·Helium)를 먼저 함께 보내고, GEMINI_ANALYSIS_WAVE_MS 안에
// 끝난 답이 없으면 다음 GEMINI_ANALYSIS_WAVE개를 더 보낸다(2026-12-27 사용자 결정). 가장 먼저 온전한 답을 다 쓴 모델을 쓴다.
// 45초: 실측에서 Helium이 low로 약 26초에 끝나, 늦거나 붐빌 때만 출발한다. 마지막 모델은 이전 세대 미리보기라 그 뒤에도 조용할 때만 쓰는 보험이다.
// Helium(Gemini 4, 무료)은 2026-12-19에 넷째로 더했다. 한 번 정리할 때 하루 한도를 한 모델 더 쓴다.
export const GEMINI_ANALYSIS_MODELS = ["gemini-4-hydrogen", "gemini-helium", "gemini-3.8-flash", "gemini-3.6-flash", "gemini-3-flash-preview"];
export const GEMINI_ANALYSIS_TOGETHER = 2;
export const GEMINI_ANALYSIS_WAVE = 2;
export const GEMINI_ANALYSIS_WAVE_MS = 45000;
// 붐빔(5xx)으로 실패해도 잠시 뒤 한 번 더 보낼 모델. 가장 빠른 모델이 503 한 번으로 빠지지 않게 한다.
export const GEMINI_ANALYSIS_RETRY_BUSY = ["gemini-helium"];
// 모델마다 정해 두는 생각(thinking) 수준. 적지 않은 모델은 모델 기본값을 쓴다(Hydrogen은 high, 3.8·3.6은 medium).
// 초안·분석은 모두 low로 둔다: Helium 실측에서 medium은 약 1.7배 걸렸고 관찰 정확도는 같았다(2026-12-27 사용자 결정). 거부하면 빼고 다시 보낸다(gemini-race.js).
export const GEMINI_ANALYSIS_THINKING_LEVELS = {
  "gemini-4-hydrogen": "low",
  "gemini-helium": "low",
  "gemini-3.8-flash": "low",
  "gemini-3.6-flash": "low",
  "gemini-3-flash-preview": "low"
};
// 일반 모델로 대신 받아적을 때의 수준. 화자를 소리로 구분해야 해서 초안·분석만큼 낮추지 않는다.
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

// 동료평가 플랫폼의 피드백 입력란 글자 수 상한
export const DRAFT_CHAR_LIMIT = 2000;
// 초안을 쓸 때 모델에게 주는 상한. 모델이 한국어 글자 수를 정확히 못 세서 입력란 상한보다 낮춘다.
export const DRAFT_TARGET_CHARS = 1800;
// 대화 요약(주제별 회의록)의 상한: 긴 대화에서도 한눈에 읽히게
export const SUMMARY_MAX_TOPICS = 8;
export const SUMMARY_MAX_POINTS = 2;
export const SUMMARY_MAX_TODOS = 8;
