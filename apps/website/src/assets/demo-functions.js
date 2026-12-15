// The displayed source is derived from these exact fixed handlers.
// User input is parsed as JSON and is never evaluated as JavaScript.
async function hello(event) {
  const name = event.query?.name ?? event.body?.name ?? 'World';
  return {
    statusCode: 200,
    body: { message: 'Hello, ' + name + '!' }
  };
}
async function transform(event) {
  const items = event.body?.items ?? [];
  if (!Array.isArray(items)) {
    return { statusCode: 400, body: { error: 'items 必须为数组' } };
  }
  if (items.some(item => !item || typeof item !== 'object')) {
    return { statusCode: 400, body: { error: '每条记录必须是对象' } };
  }
  const result = items.map((item, index) => ({
    id: index + 1,
    name: String(item.name ?? '').trim(),
    price: Number.isFinite(Number(item.price)) ? Number(item.price) : 0
  }));
  return {
    statusCode: 200,
    body: { items: result, count: result.length }
  };
}
async function validate(event) {
  const { email = '', name = '' } = event.body ?? {};
  const errors = [];
  if (!String(name).trim()) errors.push('请输入姓名');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
    errors.push('邮箱格式不正确');
  }
  return {
    statusCode: errors.length ? 422 : 200,
    body: { valid: errors.length === 0, errors }
  };
}

export const examples = {
  hello: {
    filename: 'hello-world.js',
    handler: hello,
    input: { body: { name: 'Developer' } },
    hint: '修改 name，给自己打个招呼。'
  },
  transform: {
    filename: 'transform.js',
    handler: transform,
    input: { body: { items: [{ name: '  Coffee  ', price: '18' }, { name: '  Book  ', price: '42' }] } },
    hint: '试试空格、字符串价格或空数组。'
  },
  validate: {
    filename: 'validate.js',
    handler: validate,
    input: { body: { name: 'Developer', email: 'hello@example.com' } },
    hint: '删去姓名，或输入一个不完整的邮箱。'
  }
};

// This exact source is shown in the UI and published by the setup script.
for (const example of Object.values(examples)) {
  example.source = example.handler.toString().replace(/^async function \w+/, 'export async function handler');
}
