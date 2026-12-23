// 把要朗读的文字改写成语音模型能读对的样子。模型会悄悄跳过不认识的符号，所以单位、公式和缩写要先换成文字。
const UNITS = { MHz: '兆赫', GHz: '吉赫', kHz: '千赫', KHz: '千赫', Hz: '赫兹', ms: '毫秒', us: '微秒', μs: '微秒', µs: '微秒', ns: '纳秒', mm: '毫米', cm: '厘米', km: '千米', kg: '千克', mA: '毫安', μA: '微安', µA: '微安', kV: '千伏', mV: '毫伏', kW: '千瓦', kΩ: '千欧', MΩ: '兆欧', Ω: '欧', μF: '微法', µF: '微法', pF: '皮法', nF: '纳法', V: '伏', A: '安', W: '瓦', KB: '千字节', MB: '兆字节', '℃': '摄氏度', '°C': '摄氏度' };
const UNIT = new RegExp(`(\\d)\\s*(${Object.keys(UNITS).sort((a, b) => b.length - a.length).join('|')})(?![A-Za-z0-9])`, 'g');
const SIGNS = { '×': '乘', '÷': '除以', '=': '等于', '≈': '约等于', '≠': '不等于', '≤': '小于等于', '≥': '大于等于', '<': '小于', '>': '大于', '±': '正负', '+': '加', '√': '根号', '∞': '无穷大', 'Ω': '欧姆', 'π': '派', 'α': '阿尔法', 'β': '贝塔', 'μ': '缪', 'θ': '西塔', '°': '度', '&': '和' };
const SIGNS_EN = { '×': 'times', '÷': 'divided by', '=': 'equals', '≈': 'is about', '≠': 'is not equal to', '≤': 'is at most', '≥': 'is at least', '±': 'plus or minus', '+': 'plus', '&': 'and', '°': 'degrees', 'π': 'pi', '%': 'percent' };
const SUPER = '⁰¹²³⁴⁵⁶⁷⁸⁹', SUB = '₀₁₂₃₄₅₆₇₈₉', CN = '零一二三四五六七八九';
const CJK = /[㐀-鿿]/;

/** 能不能读：目前的声音只会中文和英文。 */
export const speakable = (s) => (s.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/gu) ?? []).length < s.replace(/\s/g, '').length * 0.1;

export function spoken(s) {
  const zh = CJK.test(s);
  s = s.normalize('NFC').replace(/[！-～]/g, (c) => ('，。！？；：（）'.includes(c) ? c : String.fromCharCode(c.charCodeAt(0) - 0xfee0)))
    .replace(/https?:\/\/\S+/g, zh ? '（网址）' : ' link ').replace(/[“”„‟"《》〈〉「」『』【】*_`#|~～^]/g, (c) => (/[~～]/.test(c) ? c : c === '_' ? ' ' : c === '^' ? (zh ? '的' : ' to the ') : ''))
    .replace(new RegExp(`[${SUB}]`, 'g'), (c) => SUB.indexOf(c)).replace(new RegExp(`[${SUPER}]+`, 'g'), (x) => { const n = [...x].map((c) => SUPER.indexOf(c)).join(''); return zh ? `的${n}次方` : ` to the power of ${n} `; });
  if (!zh) { // 不认识的缩写（CPU 等）模型会自己按字母读，LED 例外
    return s.replace(/[×÷=≈≠≤≥±+&°π%]/g, (c) => ` ${SIGNS_EN[c]} `).replace(/[~～]/g, ' to ').replace(/\bLED(s?)\b/g, 'L E D$1').replace(/\s+/g, ' ').trim();
  }
  return s.replace(/(\d+(?:\.\d+)?)\s*%/g, '百分之$1').replace(UNIT, (_, d, u) => d + UNITS[u])
    .replace(/(\d|[一-鿿])\s*[~～]\s*(?=\d)/g, '$1到').replace(/[~～]/g, '，').replace(/(\d)\s*[-–—]\s*(?=\d+\s*(?:[一-鿿]|$))/g, '$1到')
    .replace(/(?<=\p{L}|\d|\s|\))\s*[×÷=≈≠≤≥<>±+√∞Ωπαβμθ°&]|[×÷=≈≠≤≥±√∞Ωπαβμθ°]/gu, (m) => SIGNS[m.trim()] ?? m)
    .replace(/(?<=[\w)]) - (?=[\w(])/g, '减')
    .replace(/(?<![A-Za-z])([A-Z]+)(\d+)\.(\d+)/g, (_, a, b, c) => `${a}${b}点${digits(c)}`)
    // 型号和缩写逐个字母、数字读：AT89C51 → A T 八九 C 五一
    .replace(/(?<![a-z])[A-Z][A-Z0-9]*(?![a-z])/g, (w) => ` ${w.replace(/\d+/g, (d) => ` ${digits(d)} `).replace(/[A-Z]/g, ' $& ')} `)
    .replace(/(?<=[㐀-鿿，。、）])\s+(?=[㐀-鿿，。、（])/g, '').replace(/\s+/g, ' ').trim();
}
const digits = (d) => [...d].map((c) => CN[c]).join('');
