'use strict';
/*
 * 路由器驱动接口。面板的其余部分只依赖这里约定的方法，更换路由器时只需新增一个驱动。
 *
 *   new Driver(routerConfig)          routerConfig 即 config.json 的 "router" 整段
 *   label                             界面上显示的路由器名称
 *   async createCredential(password)  把管理密码转成可保存到本地的凭据（不要保存明文）
 *   matches(credential, password)     本地校验密码是否与已保存的凭据一致
 *   async login(credential)           登录路由器；密码被拒绝时抛出 AuthError
 *   async sample()                    采集一次，返回：
 *       {
 *         wan: { down, up } | null,   总速率，单位 字节/秒；null 表示取不到
 *         devices: [{ mac, name, ip, link, down, up }]
 *       }                             只含在线设备；down/up 为 null 表示取不到，不要填 0
 *                                     登录过期时抛出 AuthError，由采集器重新登录
 *   async bindings()                  读取静态 DHCP 绑定，返回 [{ mac, ip }]；不支持时返回 null
 *   async bind({ mac, ip, name })     新增或修改一条绑定；失败时抛出带原因的 Error
 *   async unbind(mac)                 解除一条绑定
 *   async forwards()                  读取端口转发，返回 { list, dmz }；不支持时返回 null。规则格式见 forwards.js
 *   async addForward(rule)            新建一条；失败时抛出带原因的 Error
 *   async removeForward(rule)         删除一条
 *   async applyForwards()             让修改生效；不需要时留空
 *   async diagnostics()               返回原始响应，供排查固件差异
 */
const DRIVERS = {
  xiaomi: () => require('./xiaomi'),
  oray: () => require('./oray'),
};

function createDriver(routerConfig) {
  const load = Object.prototype.hasOwnProperty.call(DRIVERS, routerConfig.driver) && DRIVERS[routerConfig.driver];
  if (!load) {
    throw new Error(`config.json 配置有误：router.driver 只能是 ${Object.keys(DRIVERS).join(' / ')}`);
  }
  return new (load())(routerConfig);
}

module.exports = { createDriver };
