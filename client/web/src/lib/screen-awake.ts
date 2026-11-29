/**
 * 屏幕常亮（Screen Wake Lock）——会议录音与席位语音通话共用的 helper（T244 从 `meeting-recorder.ts` 抽出，语义逐字不变）。
 *
 * 常亮的理由：桌面浏览器录音时锁屏会掐断采集；更实际的是**移动端 Safari 锁屏后会暂停页面的音频采集**。
 * **必须能重新拿**：切到别的标签页、系统锁屏，浏览器都会自己释放它，回到前台不会自动补上——各调用方自己挂
 * `visibilitychange`，回到前台且仍需要就再要一次。
 */
let wakeLock: WakeLockSentinel | null = null;
/**
 * **这一次"要常亮"的世代号** —— 请求是异步的、释放是同步的，所以晚到的那把锁必须能认出
 * 自己还算不算数。
 *
 * 上一版（review #1(T41)）用的是一个布尔"还想不想要"，它挡得住「起录 → 没等到锁就停」，
 * **却挡不住「起录 → 停 → 再起录」**（review #2(T41) minor）：第二次录音把那个布尔又置回
 * true，于是第一次那把迟到的锁被当成本次的装进来、再被第二把覆盖掉 ——
 * **永远没人还它，屏幕就此钉亮**。
 *
 * 世代号是单调递增的：**取和还都 `++`**，在途请求回来时对一下号，不是本代就当场自还。
 * 一个数取代了原来的布尔，不再有"两个状态位可能不同步"的问题。
 *
 * iOS 那边**不需要这一套**：`expo-keep-awake` 按 **tag** 记（同一 tag 激活多次、
 * `deactivate` 一次即解除），没有"锁对象"要认领，一个布尔意愿位就够 —— 两端形状不同是
 * 因为底下的 API 形状不同，不是漏改了一边。
 */
let awakeGen = 0;

export async function keepScreenAwake(): Promise<void> {
  // 非 secure context 下这个 API 与 `mediaDevices` 一样**根本不存在**（属性 undefined）
  if (wakeLock || typeof navigator === "undefined" || !navigator.wakeLock) return;
  const gen = ++awakeGen;
  try {
    const lock = await navigator.wakeLock.request("screen");
    // **晚到的锁**：这期间录音停了（`releaseScreenAwake` 会 `++`），或者已经换成了下一次
    // 录音（那次自己 `++` 过）—— 两种都不是本代，直接还回去，别把屏幕钉在亮着。
    if (gen !== awakeGen) {
      void lock.release().catch(() => undefined);
      return;
    }
    // 系统释放（切后台/锁屏）时把这一格清掉，否则回来时会以为还拿着、不再重新请求
    lock.addEventListener("release", () => {
      if (wakeLock === lock) wakeLock = null;
    });
    wakeLock = lock;
  } catch {
    // 省电模式、无电量策略下会拒 —— 录音本身不受影响，不值得为它弹一句错
  }
}

export function releaseScreenAwake(): void {
  // **先让在途请求全部过期，再还手上这把**：顺序反过来的话，正好在这两句之间 resolve 的
  // 请求会被当成本代而装进来，而释放已经走完了。
  awakeGen++;
  const lock = wakeLock;
  wakeLock = null;
  void lock?.release().catch(() => undefined);
}
