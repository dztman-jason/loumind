// 名字和图标只在这里改，网页版、服务器版和 PC 版都用这一份。
export default {
  zh: '知穹', // 中文界面里的名字，也是 PC 版的程序名。不能含 \ / : * ? " < > |
  en: 'LOUMIND', // 英文界面里的名字
  source: 'https://github.com/dztman-jason/loumind', // 源代码地址，显示在网页底部。AGPL 许可要求：改过后给别人用，这里要换成你自己公开的代码
  // 图标文件都放在 public 文件夹里，正方形的 .svg 或 .png，PNG 至少 256×256。只有一个图标时，把后面三项删掉即可
  logo: 'icon.svg', // 平常用
  logoBig: 'icon-big.svg', // 64 像素以上，细节多
  logoSmall: 'icon-small.svg', // 16 像素，线条少而粗
  logoFull: 'logo-full.svg', // 登录页，带名字
};
