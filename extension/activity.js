import {sensitiveUrl} from "./policy.js";

export const actions = {
  autoOn:"자동 번역 설정 켬", autoOff:"자동 번역 설정 끔",
  start:"번역 시작", stop:"번역 중지", resume:"번역 재개", skip:"자동 번역 건너뜀", error:"번역 실패"
};
export const failures = {
  budget:"누적 비용 상한 도달", quota:"잔액 또는 결제 한도 확인", credit_balance_exhausted:"크레딧 소진",
  key:"API 키 확인 필요", model:"모델 사용 불가", rate_limit:"요청이 너무 많음",
  uncertain:"처리 결과 확인 불가", refusal:"번역 거절", incomplete:"응답 미완료", invalid:"요청 또는 응답 오류"
};
export const reasons = {
  auto:"자동 번역", manual:"직접 실행", route:"페이지 이동", private:"민감한 페이지", field:"민감한 입력란",
  settings:"설정 변경", leave:"페이지를 떠남", return:"페이지로 돌아옴", disabled:"자동 번역 설정 꺼짐",
  target:"이미 번역할 언어로 작성됨", unknown:"언어 확인 불가", scope:"자동 번역 대상 아님",
  excluded:"번역 제외 사이트", disconnected:"번역 연결 끊김", check:"자동 번역 조건 확인", language:"페이지 언어 다시 확인",
  modSummaries:"한국어 모드 목록의 외국어 설명", batch:"번역 요청 처리 오류", empty:"자동 번역 대상 없음", ...failures
};

// Serialize changes from concurrent tabs, including clear. A failed write must
// neither interrupt translation nor prevent the next entry from being saved.
let writing = Promise.resolve();
function update(fn) {
  const result = writing.then(fn);
  writing = result.catch(()=>{});
  return result;
}
export function clearActivity() {
  return update(()=>chrome.storage.local.remove("activity"));
}
export function recordActivity(tab, {event,reason,sensitive}, url) {
  if (tab.incognito || typeof event !== "string" || !Object.hasOwn(actions,event) ||
      typeof reason !== "string" || !Object.hasOwn(reasons,reason) ||
      (url && (event === "autoOn" || event === "autoOff"))) return;
  const row = {time:Date.now(),event,reason};
  return update(async () => {
    const {activity = [], settings} = await chrome.storage.local.get(["activity","settings"]);
    const always = url && settings?.sites?.[url.hostname]?.policy === "always";
    if (url && sensitive === false && !sensitiveUrl(url) && reason !== "private" && reason !== "field") {
      row.tabId = tab.id;
      if (always) row.host = url.hostname;
    }
    const last = activity.find(item=>item.tabId === row.tabId);
    // Ignore routine checks outside saved sites, but explain a recent stop.
    if (event === "skip" && !always && reason !== "field" && reason !== "excluded" &&
        !(last?.event === "stop" && row.time - last.time < 10000)) return;
    if (last?.event === event && last.reason === reason && last.host === row.host && row.time - last.time < 10000) return;
    await chrome.storage.local.set({activity:[row,...activity.slice(0,99)]});
  }).catch(()=>{});
}
