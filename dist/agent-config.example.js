// 이 파일을 복사해서 dist/agent-config.js 로 저장하고 apiKey를 채워 넣으세요.
// agent-config.js는 .gitignore에 등록되어 있어서 깃에 올라가지 않습니다.
window.GWANAK_AGENT_CONFIG = {
  apiKey: '', // Google AI Studio에서 발급받은 Gemini API 키
  baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
  model: 'gemini-3.8-flash', // AI Studio에서 키 받을 때 모델명을 다시 확인해주세요
};
