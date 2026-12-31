// 둘러보기에 쓰는 예시 대화와 결과. 모두 지어낸 것이다.
// 모델 응답과 같은 모양(analysisRaw)으로 두어, 실제 결과와 같은 계산·그리기 코드를 그대로 지난다.
import { TRANSCRIBE_MODEL } from "./constants.js";

const A = "화자1"; // 평가자
const B = "화자2"; // 피평가자

const TALK = [
  [A, "안녕하세요, 오늘 캐시 미션 평가하러 왔어요. 먼저 전체 구조부터 설명해 주실래요?"],
  [B, "네, 반갑습니다. 조회한 값을 캐시에 넣어 두고, 같은 요청이 오면 저장소까지 가지 않고 바로 돌려주는 구조예요."],
  [A, "그러면 오래된 값은 언제 비우나요?"],
  [B, "값을 읽을 때 만료 시각을 확인해요. 저장할 때 TTL로 만료 시각을 같이 적어 두고, 읽는 순간 그 시각이 지났으면 지우고 새로 가져와요."],
  [A, "타이머로 한꺼번에 지우는 방법도 있는데, 읽을 때 확인하기로 한 이유가 있나요?"],
  [B, "타이머는 도는 간격 사이에 이미 만료된 값을 돌려줄 수 있어서요. 조금 느려도 맞는 값을 주는 게 낫다고 봤어요."],
  [A, "아, 그 기준이 분명해서 이해가 잘 됐어요. 그런데 한 번도 다시 안 읽는 값은 어떻게 돼요?"],
  [B, "어, 그건 계속 남아 있겠네요. 거기까지는 생각을 못 했어요."],
  [A, "그럼 메모리가 계속 늘 수 있으니까, 개수 상한을 두고 오래 안 쓴 것부터 지우는 LRU를 붙여 보면 어떨까요?"],
  [B, "잠깐만요, 오래 안 쓴 것부터라는 게 저장한 지 오래된 순서라는 뜻인가요?"],
  [A, "아니요, 마지막으로 읽은 지 오래된 순서예요. 자주 읽는 값은 저장한 지 오래돼도 남겨 두는 거예요."],
  [B, "아, 이해했어요. 개수 상한부터 넣고 LRU로 바꿔 볼게요."],
  [A, "그리고 README에서 실행 명령이 맨 아래에 있어서 찾는 데 조금 걸렸어요. 맨 위로 올리면 좋겠어요."],
  [B, "네, 실행 명령을 맨 위로 옮길게요. 혹시 테스트는 어디까지 쓰면 충분할까요?"],
  [A, "음, 그건 저도 잘 모르겠어요. 오늘 설명 덕분에 만료 처리는 확실히 이해했어요."],
  [B, "저도 놓친 부분을 알게 돼서 좋았어요. 감사합니다."]
];

// 말한 시각은 글자 수와 말 빠르기(초당 음절)로 만든다.
const RATE = { [A]: 4.5, [B]: 5.2 };
const GAP_SEC = 0.6;

function withTimes(talk) {
  let at = 2;
  return talk.map(([speaker, text]) => {
    const start = at;
    const end = start + text.replace(/[^가-힣A-Za-z]/g, "").length / RATE[speaker];
    at = end + GAP_SEC;
    return { speaker, text, start, end, section: 0 };
  });
}

export const TOUR_SAMPLE = {
  entries: withTimes(TALK),
  sections: [{ index: 0, modelId: TRANSCRIBE_MODEL }],
  mission: { terms: [{ term: "캐시" }, { term: "TTL" }, { term: "LRU" }] },
  drafts: [
    {
      from: A,
      to: B,
      text: `캐시 미션 설명 잘 들었어요.

캐시를 언제 비울지
- 값을 읽을 때 만료 시각을 확인해, 지났으면 지우고 새로 가져오도록 구현하셨어요. 타이머로 지우면 그 사이에 만료된 값을 돌려줄 수 있다는 이유까지 설명해 주셨어요.
- “조금 느려도 맞는 값을 주는 게 낫다”고 기준을 분명히 말씀하셔서 이해하기 쉬웠어요.
- 다시 읽지 않는 값은 지워지지 않고 계속 남는다는 점을 함께 확인했어요. 개수 상한을 두고, LRU로 오래 안 읽은 값부터 지우도록 바꿔 보시면 좋겠어요.

README
- 실행 명령이 맨 아래에 있어 찾는 데 조금 걸렸어요. 맨 위로 옮겨 보시면 좋겠어요.`
    },
    {
      from: B,
      to: A,
      text: `질문 덕분에 제가 놓친 부분을 찾았어요.

- “한 번도 다시 안 읽는 값은 어떻게 돼요?”라고 물어봐 주셔서, 만료된 값이 메모리에 계속 남을 수 있다는 걸 알게 됐어요.
- LRU는 저장한 순서가 아니라 마지막으로 읽은 지 오래된 순서로 지운다고 바로잡아 주셨어요. 자주 읽는 값은 남겨 둔다는 설명 덕분에 차이를 이해했어요.
- README의 실행 명령을 찾는 데 시간이 걸렸다고 알려 주셔서, 무엇을 고칠지 분명해졌어요.
- 테스트를 어디까지 쓰면 충분한지는 함께 답을 찾지 못했어요.`
    }
  ],
  // 초안마다 플랫폼 기준에 닿은 문장의 첫머리
  criteria: [
    {
      specific: ["값을 읽을 때 만료 시각을", "실행 명령이 맨 아래에"],
      constructive: ["개수 상한을 두고, LRU로", "맨 위로 옮겨 보시면"],
      technical: ["타이머로 지우면 그 사이에"]
    },
    {
      specific: ["“한 번도 다시 안 읽는", "README의 실행 명령을"],
      constructive: ["테스트를 어디까지 쓰면"],
      technical: ["LRU는 저장한 순서가"]
    }
  ],
  analysisRaw: {
    roles: [
      { speaker: A, role: "평가자", line: 1, quote: "오늘 캐시 미션 평가하러 왔어요" },
      { speaker: B, role: "피평가자", line: 6, quote: "조금 느려도 맞는 값을 주는 게 낫다고 봤어요" }
    ],
    summary: {
      topics: [
        {
          line: 2,
          title: "오래된 값을 비우는 때",
          points: [
            { line: 4, text: "값을 읽을 때 만료 시각을 확인하고, 지났으면 새로 가져온다", byName: false },
            { line: 6, text: "조금 느려도 맞는 값을 주려고 타이머 대신 골랐다", byName: true }
          ]
        },
        {
          line: 7,
          title: "다시 읽지 않는 값",
          points: [
            { line: 8, text: "지금은 지워지지 않고 계속 남는다", byName: false },
            { line: 9, text: "개수 상한과 LRU를 제안했다", byName: true }
          ]
        },
        { line: 13, title: "README", points: [{ line: 13, text: "실행 명령이 맨 아래에 있어 찾기 어려웠다", byName: true }] }
      ],
      todos: [
        { line: 12, text: "개수 상한을 넣고 LRU로 바꾸기" },
        { line: 14, text: "실행 명령을 README 맨 위로 옮기기" }
      ]
    },
    flow: [
      { line: 1, kind: "스몰톡" },
      { line: 2, kind: "미션" },
      { line: 13, kind: "칭찬·비판" }
    ],
    questions: [
      { line: 1, quote: "먼저 전체 구조부터 설명해 주실래요?", answered: true },
      { line: 3, quote: "그러면 오래된 값은 언제 비우나요?", answered: true },
      { line: 5, quote: "읽을 때 확인하기로 한 이유가 있나요?", answered: true },
      { line: 7, quote: "한 번도 다시 안 읽는 값은 어떻게 돼요?", answered: true },
      { line: 14, quote: "혹시 테스트는 어디까지 쓰면 충분할까요?", answered: false, ask: "테스트를 어디까지 쓰면 충분한지" }
    ],
    confusions: [{ line: 10, quote: "저장한 지 오래된 순서라는 뜻인가요?" }],
    feedbacks: [
      { line: 9, quote: "개수 상한을 두고 오래 안 쓴 것부터 지우는 LRU를 붙여 보면 어떨까요?", grounded: true, nextAction: true },
      { line: 13, quote: "README에서 실행 명령이 맨 아래에 있어서 찾는 데 조금 걸렸어요", grounded: true, nextAction: true }
    ],
    explanations: [
      { line: 4, term: "TTL", quote: "저장할 때 TTL로 만료 시각을 같이 적어 두고" },
      { line: 11, term: "LRU", quote: "마지막으로 읽은 지 오래된 순서예요" }
    ]
  },
  // 첫 장면: 이 줄들의 대화가 두 초안의 이 항목이 된다(항목은 첫머리로 찾는다).
  glance: { lines: [7, 8, 9], bullets: ["다시 읽지 않는 값은", "“한 번도 다시 안 읽는"] }
};
