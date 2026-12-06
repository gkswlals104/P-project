// 이 파일을 복사해서 dist/agent-config.js 로 저장하고 apiKey를 채워 넣으세요.
// agent-config.js는 .gitignore에 등록되어 있어서 깃에 올라가지 않습니다.
window.GWANAK_AGENT_CONFIG = {
  apiKey: '', // Google AI Studio에서 발급받은 Gemini API 키
  baseURL: 'https://generativelanguage.googleapis.com/v1beta',
  model: 'gemini-4-hydrogen', // 기본 모델 (혼잡하면 아래 fallbackModels 순서로 자동 전환)
  // 기본 모델이 혼잡(503 등)할 때 순서대로 넘어갈 대체 모델. 생략하면 agent.js의 기본값을 씀.
  fallbackModels: ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-3.8-flash'],
};
