'use strict';
// Executa o Lua da aplicação e simula somente os comandos Redis, sem serviços externos.
const assert = require('node:assert/strict');
const { lua, lauxlib, lualib, to_luastring, to_jsstring } = require('fengari');

function push(state, value) {
  if (Array.isArray(value)) {
    lua.lua_newtable(state);
    value.forEach((item, index) => {
      push(state, item);
      lua.lua_rawseti(state, -2, index + 1);
    });
  } else if (typeof value === 'boolean') lua.lua_pushboolean(state, value);
  else if (typeof value === 'number') lua.lua_pushinteger(state, value);
  else lua.lua_pushstring(state, to_luastring(value));
}

function read(state) {
  switch (lua.lua_type(state, -1)) {
    case lua.LUA_TTABLE:
      return Array.from({ length: lua.lua_rawlen(state, -1) }, (_, index) => {
        lua.lua_rawgeti(state, -1, index + 1);
        const result = read(state);
        lua.lua_pop(state, 1);
        return result;
      });
    case lua.LUA_TNUMBER: return lua.lua_tointeger(state, -1);
    case lua.LUA_TBOOLEAN: return lua.lua_toboolean(state, -1);
    default: return to_jsstring(lua.lua_tostring(state, -1));
  }
}

function executeLua(source, keys, args, redisCall) {
  const state = lauxlib.luaL_newstate();
  try {
    lualib.luaL_openlibs(state);
    lua.lua_newtable(state);
    lua.lua_pushcfunction(state, inner => {
      const args = Array.from({ length: lua.lua_gettop(inner) }, (_, index) =>
        to_jsstring(lua.lua_tostring(inner, index + 1)));
      push(inner, redisCall(args));
      return 1;
    });
    lua.lua_setfield(state, -2, to_luastring('call'));
    lua.lua_setglobal(state, to_luastring('redis'));
    push(state, keys);
    lua.lua_setglobal(state, to_luastring('KEYS'));
    push(state, args.map(String));
    lua.lua_setglobal(state, to_luastring('ARGV'));
    const status = lauxlib.luaL_dostring(state, to_luastring(source));
    assert.equal(status, lua.LUA_OK, status === lua.LUA_OK ? '' : read(state));
    return read(state);
  } finally {
    lua.lua_close(state);
  }
}

function createMetricsRedis() {
  const entries = new Map();
  const expiry = new Map();
  const calls = [];
  let unavailable = false;
  function redisCall([command, key, ...args]) {
    const [field, value] = args;
    const entry = entries.get(key);
    switch (command) {
      case 'HEXISTS': return Number(entry?.has(field) || false);
      case 'GET': return entry ?? false;
      case 'INCR': {
        const next = (entry ?? 0) + 1;
        entries.set(key, next);
        return next;
      }
      case 'EXPIRE':
        expiry.set(key, Number(field));
        return 1;
      case 'HGET': return entry?.get(field) ?? false;
      case 'HMGET': return args.map(name => entry?.get(name) ?? false);
      case 'HSET':
      case 'HINCRBY': {
        const hash = entry ?? new Map();
        const next = command === 'HSET' ? value : Number(hash.get(field) || 0) + Number(value);
        hash.set(field, next);
        entries.set(key, hash);
        return next;
      }
      default: throw new Error('Unsupported Redis command: ' + command);
    }
  }
  function fetch(url, request) {
    assert.equal(String(url), 'https://metrics-test.upstash.io/');
    assert.equal(request.headers.Authorization, 'Bearer local-redis-test-only');
    assert.equal(request.redirect, 'error');
    const [command, source, count, ...values] = JSON.parse(request.body);
    assert.equal(command, 'EVAL');
    calls.push(values);
    if (unavailable) return new Response('', { status: 503 });
    return Response.json({ result: executeLua(source, values.slice(0, count), values.slice(count), redisCall) });
  }
  return { fetch, calls, entries, expiry, fail(value) { unavailable = value; } };
}

function setupMetrics({ encoding = 'base64url', general = false } = {}) {
  const originalFetch = global.fetch;
  const fixture = createMetricsRedis();
  const env = {
    METRICS_ENABLED: 'true',
    METRICS_GENERAL_PAGEVIEWS: String(general),
    METRICS_ADMIN_TOKEN: require('node:crypto').randomBytes(32).toString(encoding),
    UPSTASH_REDIS_REST_URL: 'https://metrics-test.upstash.io',
    UPSTASH_REDIS_REST_TOKEN: 'local-redis-test-only',
    VERCEL: '0'
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  global.fetch = (url, request) => String(url) === env.UPSTASH_REDIS_REST_URL + '/'
    ? fixture.fetch(url, request) : originalFetch(url, request);
  return {
    ...fixture,
    token: env.METRICS_ADMIN_TOKEN,
    close() {
      global.fetch = originalFetch;
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  };
}

module.exports = { setupMetrics };
