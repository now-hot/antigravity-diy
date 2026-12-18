'use strict';

const limit = 32 * 1024;
const protocols = new Map([
  ['genai', 'Gemini'],
  ['responses', 'OpenAI Responses'], ['openai-responses', 'OpenAI Responses'],
  ['chat', 'OpenAI Chat Completions'], ['chat.completions', 'OpenAI Chat Completions'],
  ['chat/completions', 'OpenAI Chat Completions'], ['openai-completions', 'OpenAI Chat Completions'],
  ['messages', 'Anthropic Messages'], ['anthropic-messages', 'Anthropic Messages'],
]);
const hints = {
  400: '请求格式不受支持，请检查协议、模型和参数。',
  401: '认证失败，请检查 API 密钥及其所属的服务地址。',
  402: '请检查账户余额和计费设置。',
  403: '访问被拒绝，请检查项目和模型的使用权限。',
  404: '请核对服务地址、接口路径及模型 ID。',
  405: '接口不支持该请求方式，请核对协议和接口路径。',
  408: '请求超时，请稍后重试。',
  413: '请求过大，请缩短上下文或减少附件。',
  422: '参数校验失败，请核对协议和模型支持的参数。',
  429: '请检查账户额度和请求频率，稍后重试。',
};
const codes = new Map([
  ['invalid_api_key', hints[401]], ['authentication_error', hints[401]],
  ['permission_error', hints[403]], ['insufficient_permissions', hints[403]],
  ['not_found_error', hints[404]], ['model_not_found', '请核对模型 ID，并确认当前项目有权使用该模型。'],
  ['billing_error', hints[402]], ['insufficient_quota', '可用额度不足，请检查账户余额和项目预算。'],
  ['rate_limit_exceeded', '请求受到限流，请降低请求频率并稍后重试。'],
  ['rate_limit_error', '请求受到限流，请降低请求频率并稍后重试。'],
  ['invalid_request_error', hints[400]], ['invalid_type', hints[422]],
  ['unsupported_parameter', '请移除不支持的参数，或更换兼容的模型和协议。'],
  ['unsupported_value', '请核对当前模型支持的参数值。'],
  ['unknown_parameter', '请检查参数名称及接口版本。'],
  ['missing_required_parameter', '请补齐接口的必填参数。'],
  ['context_length_exceeded', '已超过模型的上下文长度限制，请缩短对话或减少输出上限。'],
  ['request_too_large', hints[413]], ['timeout_error', hints[408]],
  ['server_error', '上游服务出错，请稍后重试。'], ['api_error', '上游服务出错，请稍后重试。'],
  ['overloaded_error', '上游服务繁忙，请稍后重试。'],
]);
const fields = new Set([
  'model', 'input', 'instructions', 'messages', 'tools', 'tool_choice', 'stream', 'store',
  'temperature', 'top_p', 'max_tokens', 'max_output_tokens', 'max_completion_tokens',
  'reasoning', 'reasoning_effort', 'reasoning.effort', 'reasoning.experimental',
  'reasoning.experimental.persistent', 'clock',
]);

async function readError(response) {
  const body = response.body;
  if (!body || body.locked) return;
  if (Number(response.headers?.get('content-length')) > limit) {
    body.cancel().catch(() => {});
    return;
  }

  // Fetch exposes a byte stream. Custom Response bodies can also be ordinary streams.
  let reader;
  let byob = true;
  try {
    reader = body.getReader({ mode: 'byob' });
  } catch {
    byob = false;
    reader = body.getReader();
  }
  let finished = false;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, 2000);
  try {
    let bytes = new Uint8Array(limit);
    let size = 0;
    while (size < limit) {
      const { value, done } = byob ? await reader.read(bytes.subarray(size)) : await reader.read();
      if (timedOut) return;
      if (byob) bytes = new Uint8Array(value.buffer);
      if (done) {
        finished = true;
        break;
      }
      if (!(value instanceof Uint8Array) || !value.byteLength || value.byteLength > limit - size) return;
      if (!byob) bytes.set(value, size);
      size += value.byteLength;
    }
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size)));
    return data?.error;
  } finally {
    clearTimeout(timer);
    if (!finished && !timedOut) reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function describeFailure(response, api, persistent) {
  const status = response.status;
  const protocol = protocols.get(api) || '上游接口';
  const error = await readError(response).catch(() => null);
  const code = [error?.code, error?.type].find(key => codes.has(key));
  const field = fields.has(error?.param) ? error.param : '';
  const detail = [code, field && '字段 ' + field].filter(Boolean).join('，');
  const label = protocol + ' 请求失败（HTTP ' + status + (detail ? '，' + detail : '') + '）。';
  const hint = codes.get(code) || hints[status] || (status >= 500
    ? '上游服务暂时不可用，请稍后重试。' : '请检查服务地址、协议及模型设置。');
  if (persistent && (status === 400 || status === 422) &&
      (field === 'clock' || field?.startsWith('reasoning.experimental') ||
       (typeof error?.message === 'string' && /\b(?:clock|reasoning\.experimental\.persistent)\b/i.test(error.message)))) {
    return label + '当前接口可能不支持持续模式所需的 clock 或 reasoning.experimental.persistent。请关闭持续模式后重试，或改用支持这些功能的接口。';
  }
  return label + hint;
}

module.exports = { describeFailure };
