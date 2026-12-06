// 이 파일을 복사해서 dist/agent-config.js 로 저장하고 apiKey를 채워 넣으세요.
// agent-config.js는 .gitignore에 등록되어 있어서 깃에 올라가지 않습니다.
window.GWANAK_AGENT_CONFIG = {
  apiKey: '', // Alibaba Cloud Model Studio에서 발급받은 API 키 (sk-로 시작)
  baseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', // 가입 지역이 Singapore/US면 그대로 사용
  model: 'qwen3.7-flash',
};
