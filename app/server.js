'use strict';
// 启动入口：运行面板主进程，负责更新后的重启，以及新版本启动失败时的回滚。
const { spawn } = require('child_process');
const path = require('path');
const { RESTART_CODE, UPDATE_DIR, rollback, finish, interrupted } = require('./updater');

const log = (msg) => console.log(`[${new Date().toTimeString().slice(0, 8)}] ${msg}`);
let child;
let stopping = false;

function run(updated) {
  let ready = false;
  child = spawn(process.execPath, [path.join(__dirname, 'main.js')], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
  child.on('error', (e) => {
    console.error(`[ERROR] 启动失败：${e.message}`);
    if (!child.pid) ended(1);
  });
  child.on('message', (m) => {
    if (m !== 'ready') return;
    ready = true;
    if (updated) finish(UPDATE_DIR);
  });
  child.on('exit', (code) => ended(code === null ? 1 : code));

  function ended(code) {
    if (code === RESTART_CODE && !stopping) return run(true);
    if (updated && !ready && code !== 0 && !stopping) {
      try {
        rollback(UPDATE_DIR);
      } catch (e) {
        console.error(`[ERROR] 恢复旧版本失败：${e.message}。请重新解压部署包覆盖（保留 data 和 config.json）`);
        process.exit(1);
      }
      log('新版本启动失败，已恢复旧版本');
      return run(false);
    }
    return process.exit(code);
  }
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP']) {
  process.on(signal, () => {
    stopping = true;
    if (child.connected) child.send('stop', () => {});
  });
}

if (interrupted(UPDATE_DIR)) {
  try {
    rollback(UPDATE_DIR);
    log('上次更新中途中断，已恢复旧版本');
  } catch (e) {
    console.error(`[ERROR] 恢复旧版本失败：${e.message}`);
  }
}
run(false);
