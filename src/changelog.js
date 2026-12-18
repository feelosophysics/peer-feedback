// 사용자에게 보여 주는 업데이트 내역. 새 배포는 맨 위에 더한다.
// - at: 배포한 시각(한국 시간). kind: new 새 기능 | fast 더 빠르게 | better 개선 | fix 고침
// - 쓰는 사람이 느끼는 변화만 적는다. 코드 구조나 모델 이름 같은 내부 사정은 적지 않는다.
export const CHANGE_KINDS = { new: "새 기능", fast: "더 빠르게", better: "개선", fix: "고침" };

export const RELEASES = [
  {
    at: "2026-12-18T13:32:00+09:00",
    changes: [
      { kind: "better", title: "QR이 잘 안 읽히면 확대하라고 알려 줘요", desc: "키를 연결할 때 카메라 화면에 ‘사진을 확대해 QR을 크게 보여 주세요’ 안내가 잠깐 떠요. 한동안 못 읽으면 한 번 더 알려 줘요." },
      { kind: "fast", title: "초안을 더 빨리 받아요", desc: "AI 모델 세 개에 한꺼번에 보내고 가장 먼저 다 쓴 모델의 초안을 보여 줘요. 셋 다 답이 없으면 다른 모델로 한 번 더 시도해요." },
      { kind: "new", title: "키가 있어도 녹음 중에 글자가 보여요", desc: "녹음하는 동안 Gemini 실시간 받아적기로 말이 바로 글자로 떠요. 보여 주기만 하고, 대본은 녹음 뒤 말한 사람을 나눠 다시 받아적어요. 실시간 받아적기가 안 되면 Chrome 음성인식으로 대신 보여 줘요." },
      { kind: "fix", title: "정리 중 ‘취소’ 버튼을 없앴어요", desc: "요청 한 줄만 지우는 버튼처럼 보였지만 실제로는 초안 쓰기 전체를 멈춰, 멈춘 채로 남았어요." }
    ]
  },
  {
    at: "2026-12-18T12:44:00+09:00",
    changes: [
      { kind: "better", title: "바다를 항해하는 색으로 바꿨어요", desc: "화면 전체를 바다 빛으로, 주 버튼을 돛 노랑으로 바꿨어요. 초안·대본처럼 읽고 고치는 칸은 배경이 비치지 않게 흰 바탕을 그대로 두었어요." },
      { kind: "better", title: "녹음 버튼에 마이크와 소리 물결을 넣었어요", desc: "빨간 녹음 버튼 안에 마이크와 소리 물결을 그렸어요." },
      { kind: "fix", title: "역할 근거가 잘리지 않아요", desc: "AI가 역할을 짐작한 근거를 사람마다 한 줄씩 끝까지 보여 줘요." },
      { kind: "better", title: "AI에게 보내는 지시를 녹음을 끝낼 때 봐요", desc: "‘녹음 끝내기’를 누르면 뜨는 확인창에서 지시를 보고 고칠 수 있어요. 녹음 중에 미리 받아적어서, 끝내자마자 초안을 쓰기 시작하기 때문이에요." },
      { kind: "better", title: "역할이 맞는지 초안 위에서 봐요", desc: "AI가 짐작한 평가자·피평가자를 초안 위에 보여 줘요. 반대로 잡혔으면 바로 바꿀 수 있어요." },
      { kind: "better", title: "기본 지시를 줄였어요", desc: "기본 말투는 정중한 해요체만 정하고, 감탄해도 된다거나 한 줄로 쓰라는 지시는 뺐어요." },
      { kind: "better", title: "대화 돌아보기 설명을 줄였어요", desc: "해석을 덧붙이던 문장을 빼고, 숫자를 읽는 데 필요한 뜻풀이만 남겼어요." },
      { kind: "better", title: "대화 돌아보기에서 사람을 이름으로 표시해요", desc: "●▲ 기호가 ‘잘함·보통’처럼 읽혀서, 사람 색을 채운 ‘화자1’·‘화자2’ 이름표로 바꿨어요." },
      { kind: "fix", title: "미션 묶음 이름을 과정 이름에 맞췄어요", desc: "미션 고르기의 ‘기본’ 묶음을 ‘도구’로 바꿨어요." }
    ]
  },
  {
    at: "2026-12-18T11:13:00+09:00",
    changes: [
      { kind: "better", title: "대화 돌아보기가 두 사람을 나란히 보여 줘요", desc: "‘나는 평가자/피평가자’를 고르지 않아도 돼요. 말한 몫, 말 빠르기, 질문과 되물음을 두 사람 모두 같은 기준으로 보여 주고, 사람마다 색과 함께 ●▲ 모양으로도 나눠요." },
      { kind: "new", title: "대화 흐름을 한 줄로 봐요", desc: "미션 이야기, 칭찬·비판, 스몰톡에 시간을 얼마나 썼는지와 대화에 나온 미션 용어를 보여 줘요." },
      { kind: "new", title: "평가 플랫폼 기준을 함께 봐요", desc: "구체성, 건설성, 기술적 정확성마다 대화에서 쓸 만한 말을 골라 주고, 초안 아래에는 각 기준에 닿은 문장을 표시해요. 비어 있는 기준은 대화 속 재료를 알려 줘요." },
      { kind: "better", title: "초안이 아쉬운 점도 사실대로 담아요", desc: "대화에서 드러난 막힌 지점이나 함께 찾은 문제를 감추지 않고, 대화에 근거가 있을 때만 다음에 해 볼 행동을 짝지어 써요." },
      { kind: "new", title: "의견을 보낼 곳이 생겼어요", desc: "위쪽 ‘의견 보내기’를 누르면 Discord DM으로 보내는 법과 GitHub에 남기거나 코드로 함께 고치는 법을 볼 수 있어요." },
      { kind: "better", title: "‘새 대화 녹음하기’가 버튼으로 잘 보여요", desc: "결과 화면 맨 아래 버튼에 흰 바탕을 넣었어요." }
    ]
  },
  {
    at: "2026-12-18T09:40:00+09:00",
    changes: [
      { kind: "better", title: "첫 화면이 단순해졌어요", desc: "미션을 고르고 빨간 녹음 버튼을 누르면 돼요. ‘AI에게 보내는 지시’는 녹음이 끝난 뒤 정리하는 화면과 결과 화면에서 고쳐요." },
      { kind: "better", title: "API 키가 있을 때와 없을 때를 예시로 비교해요", desc: "녹음 버튼을 누르면 두 방식의 대본이 어떻게 다른지 보여 줘요. Gemini API 키를 연결하면 누가 말했는지 나눠 받아적고 초안까지 써요." },
      { kind: "better", title: "메모장과 진행 기록이 처음부터 보여요", desc: "넓은 화면에서는 메모장이 열린 채 시작하고, 적은 메모는 초안에 반영돼요. 아래 상세 로그도 펼쳐져 있어요. 둘 다 접을 수 있어요." },
      { kind: "better", title: "키와 지시가 든 QR을 사진으로 저장해요", desc: "폰에 뜬 QR 아래 ‘사진으로 저장’을 누르면 사진첩에 넣을 수 있어요. 고친 지시를 담아 가는 기능은 키를 연결했을 때 쓸 수 있어요." }
    ]
  },
  {
    at: "2026-12-18T08:10:00+09:00",
    changes: [
      { kind: "new", title: "고친 지시를 다음에도 쓸 수 있어요", desc: "‘AI에게 보내는 지시’ 창의 ‘QR로 가져가기’로 키와 고친 지시를 폰에 담아 두세요. 다음에는 그 사진을 카메라에 비추면 한 번에 불러와요." },
      { kind: "better", title: "기본 지시가 간결해졌어요", desc: "쓰지 말라는 표현을 늘어놓던 문장을, 바라는 모습을 적는 문장으로 바꿨어요. 형식 예시의 이름 부르는 인사도 뺐어요." },
      { kind: "better", title: "지시 창이 한눈에 보여요", desc: "모든 구역이 접힌 채 열리고, 줄마다 첫 문장을 미리 보여 줘요." },
      { kind: "better", title: "QR이 더 잘 읽혀요", desc: "카메라를 더 선명하게 켜요. QR은 화면에 크게 보여 주면 잘 읽혀요." }
    ]
  },
  {
    at: "2026-12-18T00:48:00+09:00",
    changes: [
      { kind: "new", title: "메모장이 생겼어요", desc: "위쪽 ‘메모’를 누르면 옆에 열려요. 대화하면서 적어 둔 글은 화면을 옮겨도 남고, 스위치를 켜면 초안에도 반영돼요." },
      { kind: "new", title: "AI에게 보내는 지시를 보고 고칠 수 있어요", desc: "첫 화면의 ‘AI에게 보내는 지시’에서 초안을 쓸 때 AI가 받는 글을 모두 볼 수 있어요. 말투와 초안 규칙, 형식 예시는 내 취향대로 고쳐요." },
      { kind: "better", title: "기본 말투가 가벼워졌어요", desc: "이름을 불러 시작하라거나 가벼운 표현을 넣지 말라는 지시를 뺐어요. 원하는 말투는 직접 적어 넣을 수 있어요." },
      { kind: "better", title: "시작할 때 쓰는 방식을 고를 수 있어요", desc: "키를 연결할 때와 키 없이 쓸 때 무엇이 다른지 보고 골라요. 키는 녹음한 뒤에 연결해도 돼요." },
      { kind: "better", title: "키 연결이 쉬워졌어요", desc: "키를 QR로 바꾸는 순서가 바로 보이고, 폰 말고 노트북에서도 만들 수 있어요. 왜 QR인지, 안전한지도 펼쳐 볼 수 있어요." },
      { kind: "fix", title: "오래 써도 키가 중간에 끊기지 않아요", desc: "키를 5시간까지 두고, 녹음하거나 정리하는 동안에는 지우지 않아요." }
    ]
  },
  {
    at: "2026-12-17T16:05:00+09:00",
    changes: [
      { kind: "fast", title: "초안이 더 빨리 나와요", desc: "AI 서버가 붐벼 답이 늦으면 다른 모델에도 바로 요청해요. 쓰는 중인 초안도 미리 볼 수 있어요." },
      { kind: "better", title: "초안이 사실 중심으로 바뀌었어요", desc: "막연한 칭찬 대신 대화에서 실제로 한 일과 설명을 구체적으로 담아요." },
      { kind: "new", title: "업데이트 내역이 생겼어요", desc: "무엇이 언제 바뀌었는지 첫 화면에서 볼 수 있어요." }
    ]
  },
  {
    at: "2026-12-13T23:36:00+09:00",
    changes: [{ kind: "new", title: "다른 탭에 있어도 완료를 알려 줘요", desc: "초안이 완성되거나 확인할 일이 생기면 탭 제목과 아이콘이 바뀌어요." }]
  },
  {
    at: "2026-12-13T21:29:00+09:00",
    changes: [{ kind: "better", title: "잘못된 키를 바로 알려 줘요", desc: "키를 연결하는 순간 쓸 수 있는 키인지 확인해요." }]
  },
  {
    at: "2026-12-13T21:15:00+09:00",
    changes: [
      { kind: "better", title: "화면이 새로워졌어요", desc: "꼭 필요한 버튼만 남겨 더 단순해졌어요." },
      { kind: "new", title: "키 없이도 쓸 수 있어요", desc: "대본과 함께 ChatGPT·Claude 등에 붙여넣을 메시지를 만들어 드려요." },
      { kind: "new", title: "대화 데이터를 자동으로 지워요", desc: "30분 동안 쓰지 않거나 녹음을 끝낸 지 3시간이 지나면 지워요." }
    ]
  },
  {
    at: "2026-12-13T07:02:00+09:00",
    changes: [{ kind: "better", title: "대화 돌아보기를 새로 짰어요", desc: "상대가 알아듣기 쉽게 말했는지를 중심으로 보여 줘요." }]
  },
  {
    at: "2026-12-13T00:53:00+09:00",
    changes: [
      { kind: "fast", title: "녹음하는 동안 미리 받아적어요", desc: "긴 대화도 녹음을 끝낸 뒤 기다리는 시간이 줄었어요." },
      { kind: "new", title: "대본을 바로 보고 저장할 수 있어요", desc: "받아적은 대본을 복사하거나 파일로 내려받을 수 있어요." }
    ]
  },
  {
    at: "2026-12-11T19:07:00+09:00",
    changes: [{ kind: "better", title: "받아적기 방식을 바꿨어요", desc: "받아적기 전용 모델이 목소리로 두 사람을 나눠요." }]
  },
  {
    at: "2026-12-11T08:09:00+09:00",
    changes: [{ kind: "new", title: "녹음만 하면 초안까지 나와요", desc: "받아적기, 초안 두 개, 대화 돌아보기가 한 번에 이어져요." }]
  },
  {
    at: "2026-12-09T01:12:00+09:00",
    changes: [
      { kind: "new", title: "미션을 고를 수 있어요", desc: "미션에 자주 나오는 용어를 참고해 받아적어요." },
      { kind: "fix", title: "서버가 붐벼 받아적기가 멈추던 문제를 고쳤어요", desc: "잠시 뒤 다시 시도하고, 안 되면 다른 모델로 받아적어요." }
    ]
  },
  {
    at: "2026-12-05T23:35:00+09:00",
    changes: [{ kind: "new", title: "폰 QR로 키를 보낼 수 있어요", desc: "여러 사람이 쓰는 PC에 키를 직접 입력하지 않아도 돼요." }]
  },
  {
    at: "2026-11-19T07:23:00+09:00",
    changes: [{ kind: "new", title: "첫 버전을 만들었어요", desc: "동료평가 대화로 피드백 초안을 써 주는 도구로 시작했어요." }]
  }
];

const ZONE = "Asia/Seoul";
const partsOf = (at, options) => Object.fromEntries(new Intl.DateTimeFormat("ko-KR", { timeZone: ZONE, ...options }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));

/** "12월 17일". 올해가 아니면 "2026년 12월 17일" */
export function formatReleaseDate(at, now = Date.now()) {
  const d = partsOf(at, { year: "numeric", month: "numeric", day: "numeric" });
  const thisYear = partsOf(now, { year: "numeric" }).year;
  return `${d.year === thisYear ? "" : `${d.year}년 `}${d.month}월 ${d.day}일`;
}

/** "목" */
export function formatReleaseWeekday(at) {
  return partsOf(at, { weekday: "short" }).weekday;
}

/** "16:00" */
export function formatReleaseTime(at) {
  const t = partsOf(at, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${t.hour}:${t.minute}`;
}

/** 같은 날 배포를 한 묶음으로: [{ date, weekday, releases }] (순서는 그대로) */
export function groupByDate(releases = RELEASES, now = Date.now()) {
  const groups = [];
  for (const release of releases) {
    const date = formatReleaseDate(release.at, now);
    if (groups.at(-1)?.date !== date) groups.push({ date, weekday: formatReleaseWeekday(release.at), releases: [] });
    groups.at(-1).releases.push(release);
  }
  return groups;
}
