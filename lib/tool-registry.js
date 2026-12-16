/**
 * Purge Ultra 外部工具注册表。
 * 只描述工具身份、可执行文件候选、平台提示和安全的版本参数；不安装工具、不下载代码。
 * 版本探测仅在调用方显式启用时执行，且只使用这里固定的参数。
 */
const BOTH = ['linux', 'darwin', 'win32', 'android']
const UNIX = ['linux', 'darwin', 'android']
const LINUX = ['linux', 'android']

const rows = [
  ['nmap','network',['nmap'],BOTH,['--version']],
  ['masscan','network',['masscan'],LINUX,['--version']],
  ['sqlmap','web',['sqlmap'],UNIX,['--version'],['python3']],
  ['nuclei','web',['nuclei'],BOTH,['-version']],
  ['fscan','network',['fscan'],BOTH,['-version']],
  ['gogo','network',['gogo'],UNIX,[]],
  ['ffuf','web',['ffuf'],BOTH,['-V']],
  ['dirsearch','web',['dirsearch','dirsearch.py'],UNIX,[],['python3']],
  ['gobuster','web',['gobuster'],BOTH,['version']],
  ['nikto','web',['nikto','nikto.pl'],UNIX,[]],
  ['httpx','web',['httpx'],BOTH,['-version']],
  ['subfinder','recon',['subfinder'],BOTH,['-version']],
  ['amass','recon',['amass'],BOTH,['-version']],
  ['whatweb','web',['whatweb'],UNIX,['--version'],['ruby']],
  ['wafw00f','web',['wafw00f'],UNIX,['--version'],['python3']],
  ['hydra','audit',['hydra'],UNIX,[]],
  ['john','audit',['john'],UNIX,['--list=build-info']],
  ['hashcat','audit',['hashcat'],BOTH,['--version']],
  ['metasploit','framework',['msfconsole'],UNIX,['--version']],
  ['msfconsole','framework',['msfconsole'],UNIX,['--version']],
  ['searchsploit','research',['searchsploit'],UNIX,[]],
  ['impacket','network',['impacket-smbserver','impacket-GetNPUsers','impacket-secretsdump'],UNIX,[],['python3']],
  ['crackmapexec','network',['crackmapexec','cme'],UNIX,['--version']],
  ['netexec','network',['netexec','nxc'],UNIX,['--version']],
  ['responder','network',['Responder.py','responder'],UNIX,[],['python3']],
  ['chisel','tunnel',['chisel'],BOTH,['--version']],
  ['frp','tunnel',['frpc'],BOTH,['--version']],
  ['suo5','tunnel',['suo5'],BOTH,[]],
  ['frida','mobile',['frida'],BOTH,['--version']],
  ['radare2','reverse',['radare2'],BOTH,['-v']],
  ['r2','reverse',['r2'],BOTH,['-v']],
  ['ghidra','reverse',['analyzeHeadless','ghidraRun'],BOTH,[],['java']],
  ['objdump','reverse',['objdump'],BOTH,['--version']],
  ['readelf','reverse',['readelf'],BOTH,['--version']],
  ['strings','reverse',['strings'],BOTH,['--version']],
  ['upx','reverse',['upx'],BOTH,['--version']],
  ['binwalk','reverse',['binwalk'],UNIX,['--version'],['python3']],
  ['gdb','reverse',['gdb'],BOTH,['--version']],
  ['ltrace','reverse',['ltrace'],LINUX,['--version']],
  ['strace','reverse',['strace'],LINUX,['--version']],
  ['git','system',['git'],BOTH,['--version']],
  ['curl','system',['curl'],BOTH,['--version']],
  ['wget','system',['wget'],BOTH,['--version']],
  ['nc','network',['nc'],BOTH,[]],
  ['ncat','network',['ncat'],BOTH,['--version']],
  ['socat','network',['socat'],UNIX,['-V']],
  ['python3','runtime',['python3'],BOTH,['--version']],
  ['node','runtime',['node'],BOTH,['--version']],
  ['java','runtime',['java'],BOTH,['-version']],
  ['adb','mobile',['adb'],BOTH,['version']],
]

export const TOOL_REGISTRY = Object.freeze(Object.fromEntries(rows.map(([name, category, binaries, platforms, versionArgs, dependencies = []]) => [
  name,
  Object.freeze({ name, category, binaries: Object.freeze(binaries), platforms: Object.freeze(platforms), versionArgs: Object.freeze(versionArgs), dependencies: Object.freeze(dependencies) }),
])))

export const COMMON_TOOLS = Object.freeze(Object.keys(TOOL_REGISTRY))

/** @param {unknown} name */
export function getToolMetadata(name) {
  return TOOL_REGISTRY[String(name || '').trim().toLowerCase()] || null
}

/**
 * 把未知名称规范化成安全的单个可执行文件名。
 * @param {unknown} name
 * @returns {string}
 */
export function normalizeToolName(name) {
  const value = String(name || '').trim()
  return /^[a-zA-Z0-9_.+-]{1,80}$/.test(value) ? value : ''
}
