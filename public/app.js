// Preserve older homepage fragment links after the four-page split.
if (location.pathname === "/") {
  const legacy = {"#about-touchcd":"/about","#product-examples":"/about#product-examples","#music-example":"/about#music-example","#guide":"/guide","#artist-consultation":"/for-artists","#questions":"/guide#questions"};
  const target=legacy[location.hash];
  if(target){const next=new URL(target,location.origin);next.search=location.search;location.replace(next.href);}
}
const $ = (id) => document.getElementById(id);
const set = (id, text) => { const el=$(id); if(el)el.textContent = text; };
function reservationPeriodPercent(start,deadline,now=Date.now()){
  const a=Date.parse(start),b=Date.parse(deadline);
  if(!Number.isFinite(a)||!Number.isFinite(b)||!Number.isFinite(now)||b<=a)return null;
  return Math.max(0,Math.min(100,100*(now-a)/(b-a)));
}
function reservationTimeRemaining(deadline,now=Date.now()){
  const end=Date.parse(deadline),remaining=end-now;
  if(!Number.isFinite(end))return {value:"—",unit:"",label:"締切未定"};
  if(remaining<=0)return {value:"終了",unit:"",label:"予約締切を経過"};
  if(remaining<60000)return {value:"1分未満",unit:"",label:"締切まで"};
  if(remaining<3600000)return {value:String(Math.ceil(remaining/60000)),unit:"分",label:"締切まであと"};
  if(remaining<86400000)return {value:String(Math.ceil(remaining/3600000)),unit:"時間",label:"締切まであと"};
  return {value:String(Math.ceil(remaining/86400000)),unit:"日",label:"締切まであと"};
}
const money = (amount) => `¥${amount.toLocaleString("ja-JP")}`;
const form = $("booking-form");
if (form) initializeBooking();
function quantityPlan(max){
  const limit=Math.max(0,Math.min(5,Math.floor(Number(max)||0)));
  return {main:[1,3,5].filter(n=>n<=limit),other:[2,4].filter(n=>n<=limit)};
}
function quantitySuggestion(current,max){
  const limit=Math.max(0,Math.min(5,Math.floor(Number(max)||0)));
  return [3,5].find(n=>n>current&&n<=limit)||0;
}
function quantityShippingSavings(count,fee){
  return Number.isInteger(count)&&count>=1&&Number.isSafeInteger(fee)&&fee>0?(count-1)*fee:0;
}
function initializeBooking() {
  const dialog = $("booking-dialog");
  const quantity = $("quantity");
  const delivery = $("fulfillment-field");
  const address = $("shipping-address");
  const shippingFields = $("shipping-address-fields");
  const view = document.querySelector("[data-project]");
  const params = new URLSearchParams({ artist: view.dataset.artist, project: view.dataset.project });
  let data;
  let demoCount = 0;
  let verificationId = null;
  let reservation = null;
  let round = 0;
  const demoCode = "246810";
  const verification = $("verification-form");

  // Sharing does not require a second registration or another verification code.
  function showReservationShare(result=null) {
    const actions=$("reservation-share-actions");
    if(!actions)return;
    actions.replaceChildren();
    actions.append(reservationGiftActions(view,result?.gift,reservation?.quantity??1));
  }

  function updateReservationCountdown(){
    if(!$("izumi-countdown-value")||!data)return;
    const deadline=data.campaign.deadline;
    const time=!data.accepting&&Date.parse(deadline)>Date.now()?{value:"停止中",unit:"",label:"予約受付"}:reservationTimeRemaining(deadline);
    set("izumi-countdown-value",time.value);set("izumi-countdown-unit",time.unit);set("izumi-countdown-label",time.label);
    const period=$("izumi-period-progress");
    if(period){
      const elapsed=reservationPeriodPercent(period.dataset.start,deadline);
      period.hidden=elapsed===null;period.value=elapsed??0;
      set("izumi-period-percent",elapsed===null?"—":Math.floor(elapsed)+"%");
    }
    const el=$("izumi-reservation-deadline"),parsed=Date.parse(deadline);
    if(el&&Number.isFinite(parsed)&&el.dateTime!==deadline){
      el.dateTime=deadline;
      el.textContent=new Intl.DateTimeFormat("ja-JP",{timeZone:"Asia/Tokyo",dateStyle:"long",timeStyle:"short"}).format(parsed);
    }
  }
  if($("izumi-countdown-value"))setInterval(updateReservationCountdown,30000);
  function render() {
    const { campaign, reservationGoal, paidGoal, capacity, reserved, paid, accepting } = data;
    const booked = data.unlimited ? reserved + demoCount : Math.min(capacity, reserved + demoCount);
    const canReserve = accepting && (data.unlimited || booked < capacity);
    const milestone=data.reservationMilestone, displayGoal=milestone?.target??reservationGoal;
    set("reservation-count", booked);
    if($("izumi-reservation-percent"))set("izumi-reservation-percent",(milestone?.percent??(reservationGoal>0?Math.floor(booked/reservationGoal*100):0))+"%");
    updateReservationCountdown();
    set("reservation-note", milestone?.note??(data.outcome==="failed"?"募集を終了しました。":data.outcome==="succeeded"?"製造が決定しました。":data.guideAfterClose?(booked>=reservationGoal?(accepting?"目標達成！締切まで予約受付を継続します。":"目標達成。締切後に支払い案内をお送りします。"):`目標まであと${reservationGoal-booked}個。締切後に支払い案内をお送りします。`):booked>=reservationGoal?"支払い案内の条件を達成しました。":`あと${reservationGoal-booked}個で支払い案内へ。`));
    if($("reservation-progress"))$("reservation-progress").max = displayGoal;
    set("reservation-target", displayGoal);
    if($("reservation-progress"))$("reservation-progress").value = Math.min(booked, displayGoal);
    set("payment-count", paid);
    const prePayment=data.guideAfterClose&&accepting;
    set("payment-label",prePayment?"お支払い受付前":"入金済み");
    if($("payment-count"))$("payment-count").parentElement.style.display=prePayment?"none":"";
    if($("payment-progress"))$("payment-progress").style.display=prePayment?"none":"";
    set("payment-note", data.outcome==="failed"?"製造不成立となりました。入金済みの方は返金案内をご確認ください。":data.outcome==="succeeded"?"製造が決定しました。":paid >= paidGoal ? "製造条件を達成しました。" : prePayment?`お支払い受付は無料予約締切後です。${paidGoal}個分以上の入金で製造が決定します。`:`あと${paidGoal - paid}個分のお支払いで製造決定。`);
    if($("payment-progress"))$("payment-progress").max = paidGoal;
    set("payment-target", paidGoal);
    if($("payment-progress"))$("payment-progress").value = Math.min(paid, paidGoal);
    $("open-reserve").disabled = !canReserve;
    $("mobile-reserve").disabled = !canReserve;
    $("mobile-booking").hidden = !canReserve;
    set("booking-note", canReserve ? "予約時のお支払いは0円です。" :
      !data.unlimited && booked >= capacity ? "予定数に達しました。" : "現在、予約を受け付けていません。");
    set("campaign-status", campaign.demo && !data.unlimited && booked >= capacity ? "サンプル・予定数到達" : data.status);
  }

  function renderQuantityCards(){
    const root=$("quantity-cards"),native=$("quantity-native");
    if(!root||!native)return;
    const plan=quantityPlan(quantity.options.length);
    const options={1:["自分へのひとつ","好きな音楽をいつも手元に。"],3:["大切な人にも音楽を","自分用1個、友人や家族に2個。"],5:["音楽の輪をもっと広げる","自分用と、4人の音楽仲間や家族へ。"]};
    root.replaceChildren();
    const choose=n=>{quantity.value=String(n);quantity.dispatchEvent(new Event("change",{bubbles:true}));};
    for(const n of plan.main){
      const b=fanButton("",()=>choose(n),"quantity-choice");b.dataset.quantity=String(n);b.setAttribute("aria-pressed","false");
      if(n===3)b.append(fanElement("span","プレゼントにおすすめ","quantity-recommend"));
      const head=fanElement("span",null,"quantity-choice-head");head.append(fanElement("strong",n+"個"+(n===1?"":"セット")),fanElement("strong",money(n*data.campaign.price)));
      const discs=fanElement("span",null,"quantity-discs");discs.setAttribute("aria-hidden","true");for(let i=0;i<n;i++)discs.append(fanElement("span",null,"quantity-disc"));
      b.append(head,discs,fanElement("span",options[n][0],"quantity-purpose"),fanElement("span",options[n][1],"quantity-description"),fanElement("span","税込・送料別（配送の場合）","quantity-price-note"));const saving=quantityShippingSavings(n,data.campaign.shippingFee);if(saving>0)b.append(fanElement("span","自宅配送なら送料 "+money(saving)+"お得（1個ずつ別注文と比較）","quantity-savings"));root.append(b);
    }
    if(plan.other.length){const other=fanElement("div",null,"quantity-other");other.append(fanElement("span","その他の個数"));for(const n of plan.other){const b=fanButton(n+"個 ／ "+money(n*data.campaign.price),()=>choose(n),"quantity-choice quantity-small");b.dataset.quantity=String(n);b.setAttribute("aria-pressed","false");const saving=quantityShippingSavings(n,data.campaign.shippingFee);if(saving>0)b.append(fanElement("span","配送送料 "+money(saving)+"お得*","quantity-savings"));other.append(b);}root.append(other);}if(data.campaign.shippingFee>0&&plan.other.length)root.append(fanElement("span","* 自宅配送で1個ずつ別注文した場合との比較。会場受取は送料0円。","quantity-price-note"));
    native.hidden=true;root.hidden=false;
  }

  function updateTotal() {
    const shipping = form.elements.fulfillment.value === "shipping" && !delivery.disabled;
    const fee = shipping ? data.campaign.shippingFee : 0;
    const showAddress = shipping && !data.campaign.demo && !data.addressAtPayment;
    address.hidden = !shipping || data.addressAtPayment;
    $("shipping-later-note").hidden = !shipping || !data.addressAtPayment;
    address.disabled = !showAddress;
    shippingFields.hidden = !showAddress;
    $("shipping-preview-note").hidden = !data.campaign.demo;
    if($("shipping-address-note"))$("shipping-address-note").hidden=!showAddress;
    const count=Number(quantity.value);
    $("quantity-cards")?.querySelectorAll("[data-quantity]").forEach(b=>b.setAttribute("aria-pressed",String(Number(b.dataset.quantity)===count)));
    const benefit=$("quantity-shipping-benefit");
    if(benefit){benefit.hidden=!shipping||!fee;benefit.replaceChildren();if(shipping&&fee){if(count>1){const saving=quantityShippingSavings(count,fee);benefit.append(fanElement("strong","送料 "+money(saving)+"お得！","quantity-savings"),document.createTextNode(" 1個ずつ"+count+"回注文した場合 "+money(count*fee)+" → まとめて1回 "+money(fee)+"。1個あたり約"+money(Math.round(fee/count))+"。"));}else benefit.textContent="何個予約しても送料は1注文 "+money(fee)+"。まとめて贈ると送料を抑えられます。";}}
    set("form-total", `今のお支払い 0円 ／ 後日のお支払い予定 ${money(data.campaign.price * Number(quantity.value) + fee)}（税込${shipping ? `・送料${money(fee)}込み` : ""}）`);
  }

  function openBooking() {
    if (!data || $("open-reserve").disabled || dialog.open) return;
    round++;
    form.reset();
    verification.reset();
    verification.hidden = true;
    reservation = null;
    verificationId = null;
    set("verification-error", "");
    $("receipt-example-link").hidden = true;
    $("form-intro").hidden = false;
    $("submit-reserve").disabled = false;
    $("verify-reserve").disabled = false;
    $("resend-code").disabled = false;
    $("change-email").disabled = false;
    $("booking-success").hidden = true;
    $("reservation-share-actions")?.replaceChildren();
    $("booking-fan-message")?.remove();
    $("cancel-after-booking").hidden = true;
    form.hidden = false;
    set("form-error", "");
    const remaining = data.unlimited ? 5 : data.capacity - data.reserved - demoCount;
    quantity.replaceChildren(...Array.from({ length: Math.min(5, remaining) }, (_, i) => new Option(`${i + 1}個`, i + 1)));
    quantity.value="1";renderQuantityCards();
    document.querySelectorAll(".customer-field").forEach((field) => {
      const hidden = data.campaign.demo && !field.classList.contains("preview-field");
      field.hidden = hidden;
      field.querySelector("input").disabled = hidden;
    });
    set("form-intro", data.campaign.demo ? "確認版では、入力したメールアドレスをサーバーに送りません。認証コードは次の画面に表示されます。" : "ステップ1／2：お名前・メール・個数・受取方法を入力してください。今は0円。カード情報の入力は不要です。");
    $("resend-code").hidden = data.campaign.demo;
    set("submit-reserve", data.campaign.demo ? "確認コードを表示する" : "認証コードを受け取る");
    delivery.hidden = data.campaign.shippingFee == null;
    delivery.disabled = delivery.hidden;
    if (!delivery.hidden) set("shipping-option", `自宅配送（送料 ${money(data.campaign.shippingFee)}／注文）`);
    if(data.campaign.id==="izumi-wada-jazz-date")set("pickup-option","事前支払い・2月24日のライブ会場受取（送料なし・ライブ代別）");
    updateTotal();
    dialog.showModal();
    funnelTrack(view,"reserve_open");
  }

  $("open-reserve").addEventListener("click", openBooking);
  $("mobile-reserve").addEventListener("click", openBooking);
  delivery.addEventListener("change", updateTotal);
  $("share-project").addEventListener("click", async () => {
    const url = new URL(view.dataset.sharePath || location.pathname, location.origin).href;
    try {
      if (navigator.share) await navigator.share({ title: document.title, url });
      else {
        await navigator.clipboard.writeText(url);
        set("share-result", "作品ページのURLをコピーしました。");
      }
    } catch (error) {
      if (error.name !== "AbortError") set("share-result", "共有できませんでした。作品URL：" + url);
    }
  });

  dialog.addEventListener("close", () => {
    if($("booking-success").hidden)funnelTrack(view,"reserve_close");
    round++;
    reservation = null;
    verificationId = null;
    form.reset();
    verification.reset();
    set("verification-note", "");
  });
  $("close-reserve").addEventListener("click", () => dialog.close());
  $("finish-reserve").addEventListener("click", () => dialog.close());
  quantity.addEventListener("change", updateTotal);

  $("change-email").addEventListener("click", () => {
    round++;
    reservation = null;
    verificationId = null;
    $("submit-reserve").disabled = false;
    $("resend-code").disabled = false;
    $("verify-reserve").disabled = false;
    verification.hidden = true;
    $("form-intro").hidden = false;
    form.hidden = false;
    form.elements.email.disabled ? ($("quantity-cards")?.querySelector("[aria-pressed=true]")||quantity).focus() : form.elements.email.focus();
  });

  async function api(path, body) {
    const response = await fetch(`/api/${path}?${params}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.error || "通信に失敗しました。少し時間をおいてお試しください。");
    return result;
  }

  async function prepareCode(target, message) {
    if (!reservation || !dialog.open) return;
    const current = round;
    target.disabled = true;
    set(message, "");
    try {
      const result = data.campaign.demo ? { verificationId: "demo" } : await api("verify-email", { email: reservation.email });
      if (current !== round || !dialog.open) return;
      verificationId = result.verificationId;
      funnelTrack(view,"code_sent");
      form.hidden = true;
      $("form-intro").hidden = true;
      verification.hidden = false;
      verification.reset();
      set("verification-error", "");
      set("verification-note", data.campaign.demo ? `確認版のサンプルコードは ${demoCode} です。` :
        `ステップ2／2：${reservation.email} に送信した6桁のコードを入力すると予約完了です（有効期限10分）。届かない場合は迷惑メールフォルダをご確認ください。`);
      verification.elements.code.focus();
    } catch (error) {
      funnelTrack(view,"send_error");
      if (current === round) set(message, error.message || "メールを送れませんでした。");
    } finally {
      if (current === round) target.disabled = false;
    }
  }

  form.addEventListener("input",()=>funnelTrack(view,"form_start"));
  form.addEventListener("invalid",e=>{funnelTrack(view,"form_invalid");const n=e.target.name;if(["name","email","quantity","fulfillment","postalCode","shippingAddress","consent"].includes(n))funnelTrack(view,"invalid_"+n);},true);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    funnelTrack(view,"form_submit");
    const values = Object.fromEntries(new FormData(form));
    reservation = { ...values, quantity: Number(values.quantity), price: data.campaign.price, shippingFee: values.fulfillment === "shipping" ? data.campaign.shippingFee : 0, consent: values.consent === "yes" };
    prepareCode($("submit-reserve"), "form-error");
  });

  $("resend-code").addEventListener("click", () => prepareCode($("resend-code"), "verification-error"));
  verification.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!reservation || !verificationId || !dialog.open) return;
    const current = round;
    const submit = $("verify-reserve");
    funnelTrack(view,"verify_attempt");
    const code = verification.elements.code.value.trim();
    submit.disabled = true;
    $("resend-code").disabled = true;
    $("change-email").disabled = true;
    set("verification-error", "");
    try {
      let confirmedResult=null;
      if (data.campaign.demo) {
        if (code !== demoCode) throw new Error("サンプルコードをもう一度ご確認ください。");
        demoCount += reservation.quantity;
        set("success-text", "メール認証と無料予約の流れを体験できました。");
        set("booking-reference", reservation.fulfillment === "shipping" ? "自宅配送のサンプル予約です。メール送信や支払いは発生しません。" : "会場受取のサンプル予約です。メール送信や支払いは発生しません。");
        $("receipt-example-link").hidden = reservation.fulfillment === "shipping";
        render();
      } else {
        const result = await api("reservations", { ...reservation, verificationId, code, attribution: fanAttribution(view) });
        if (current !== round || !dialog.open) return;
        confirmedResult=result;
        set("success-text", "メール認証が完了し、無料予約を受け付けました。条件を満たしたら同じアドレスへお支払いをご案内します。" + (result.confirmationSent ? "予約完了メールを送信しました。" : "予約は成立していますが、完了メールを送信できませんでした。"));
        set("booking-reference", `予約番号 ${result.id.slice(0, 8).toUpperCase()} ／ ${reservation.fulfillment === "shipping" ? "自宅配送" : "会場受取"}（番号を覚える必要はありません）${reservation.fulfillment === "shipping" ? "" : "。商品代金は事前支払いです。会場でのお支払いはできません。"}`);
        $("cancel-after-booking").hidden = false;
        try { addFanMessageAfterBooking(view,result,data.campaign.artist); } catch {}
        loadCampaign().catch(() => {});
      }
      verification.hidden = true;
      $("booking-success").hidden = false;
      try { showReservationShare(confirmedResult); } catch { /* Static invitation remains visible. */ }
      const completion = $("success-text");
      completion.tabIndex = -1;
      completion.focus();
      dialog.scrollTop = 0;
    } catch (error) {
      funnelTrack(view,"verify_error");
      if (current === round) set("verification-error", error.message || "もう一度お試しください。");
    } finally {
      if (current === round) {
        submit.disabled = false;
        $("resend-code").disabled = false;
        $("change-email").disabled = false;
      }
    }
  });

  const cancelDialog = $("cancel-dialog");
  const cancelEmailForm = $("cancel-email-form");
  const cancelCodeForm = $("cancel-code-form");
  let cancelEmail = "", cancelId = "", cancelRound = 0;
  const resetCancel = () => {
    cancelRound++;
    cancelEmail = ""; cancelId = "";
    cancelEmailForm.reset(); cancelCodeForm.reset();
    cancelEmailForm.hidden = false; cancelCodeForm.hidden = true;
    cancelEmailForm.querySelector("button").disabled = false;
    cancelCodeForm.querySelector("button").disabled = false;
    $("cancel-restart").disabled = false;
    set("cancel-result", "");
  };
  const cancelButtons = [...document.querySelectorAll("[data-cancel-reservation]")];
  if (!cancelButtons.some(button => !button.closest("#cancel-after-booking"))) {
    const button = document.createElement("button");
    button.type = "button"; button.className = "secondary"; button.textContent = "無料予約をキャンセルする";
    $("share-project").before(button); cancelButtons.push(button);
  }
  cancelButtons.forEach(button => button.addEventListener("click", () => {
    if (!data || data.campaign.demo || cancelDialog.open) return;
    if (dialog.open) dialog.close();
    resetCancel(); cancelDialog.showModal();
  }));
  $("cancel-close").addEventListener("click", () => cancelDialog.close());
  cancelDialog.addEventListener("close", resetCancel);
  $("cancel-restart").addEventListener("click", resetCancel);
  cancelEmailForm.addEventListener("submit", async event => {
    event.preventDefault();
    const current = cancelRound, button = cancelEmailForm.querySelector("button");
    button.disabled = true; set("cancel-result", "");
    try {
      const email = cancelEmailForm.elements.email.value.trim();
      const result = await api("cancel-code", { email });
      if (current !== cancelRound || !cancelDialog.open) return;
      cancelEmail = email; cancelId = result.verificationId;
      cancelEmailForm.hidden = true; cancelCodeForm.hidden = false;
      set("cancel-result", "認証コードを送信しました。有効期限は10分です。");
      cancelCodeForm.elements.code.focus();
    } catch (error) { if (current === cancelRound) set("cancel-result", error.message); }
    finally { if (current === cancelRound) button.disabled = false; }
  });
  cancelCodeForm.addEventListener("submit", async event => {
    event.preventDefault();
    const current = cancelRound, button = cancelCodeForm.querySelector("button");
    button.disabled = true; $("cancel-restart").disabled = true; set("cancel-result", "");
    try {
      await api("cancel-reservation", { email: cancelEmail, verificationId: cancelId, code: cancelCodeForm.elements.code.value.trim() });
      loadCampaign().catch(() => {});
      if (current !== cancelRound || !cancelDialog.open) return;
      cancelCodeForm.hidden = true;
      set("cancel-result", "無料予約をキャンセルしました。お支払いは発生しません。");
    } catch (error) { if (current === cancelRound) set("cancel-result", error.message); }
    finally { if (current === cancelRound) { button.disabled = false; $("cancel-restart").disabled = false; } }
  });

  const lookup=$("lookup-dialog"),lookupEmail=$("lookup-email-form"),lookupCode=$("lookup-code-form"),lookupResults=$("lookup-results");
  let lookupRound=0,lookupAddress="",lookupId="";
  function resetLookup(){lookupRound++;lookupAddress="";lookupId="";lookupEmail.reset();lookupCode.reset();lookupEmail.hidden=false;lookupCode.hidden=true;lookupResults.replaceChildren();lookupEmail.querySelector("button").disabled=false;lookupCode.querySelector("button").disabled=false;set("lookup-message","");}
  document.querySelectorAll("[data-lookup-reservation]").forEach(button=>button.addEventListener("click",()=>{if(!data||data.campaign.demo||lookup.open)return;resetLookup();lookup.showModal();}));
  $("lookup-close").addEventListener("click",()=>lookup.close());
  $("lookup-restart").addEventListener("click",resetLookup);
  lookup.addEventListener("close",resetLookup);
  lookupEmail.addEventListener("submit",async event=>{event.preventDefault();const round=lookupRound,button=lookupEmail.querySelector("button");button.disabled=true;set("lookup-message","");try{const email=lookupEmail.elements.email.value.trim(),result=await api("lookup-code",{email});if(round!==lookupRound||!lookup.open)return;lookupAddress=email;lookupId=result.verificationId;lookupEmail.hidden=true;lookupCode.hidden=false;set("lookup-message","認証コードを送信しました。有効期限は10分です。");lookupCode.elements.code.focus();}catch(e){if(round===lookupRound)set("lookup-message",e.message);}finally{if(round===lookupRound)button.disabled=false;}});
  lookupCode.addEventListener("submit",async event=>{event.preventDefault();const round=lookupRound,button=lookupCode.querySelector("button");button.disabled=true;set("lookup-message","");try{const result=await api("lookup-reservations",{email:lookupAddress,verificationId:lookupId,code:lookupCode.elements.code.value.trim()});if(round!==lookupRound||!lookup.open)return;lookupCode.hidden=true;lookupResults.replaceChildren();set("lookup-message",result.reservations.length?"ご予約内容":"この作品の予約は見つかりませんでした。");for(const row of result.reservations){const section=document.createElement("section");section.className="release-section";const title=document.createElement("h3");title.textContent=row.status;const info=document.createElement("p");info.textContent=row.quantity+"個 ／ "+(row.fulfillment==="shipping"?"自宅配送":"会場受取")+(row.total==null?"":" ／ "+money(row.total));section.append(title,info);if(row.deadline&&!row.paid){const p=document.createElement("p");p.textContent="支払期限："+new Date(row.deadline).toLocaleString("ja-JP",{timeZone:"Asia/Tokyo"})+"（日本時間）";section.append(p);}if(row.paymentPath&&/^\/payment\/[a-f0-9-]{72}$/.test(row.paymentPath)){const a=document.createElement("a");a.className="primary";a.href=row.paymentPath;a.textContent="お支払いへ進む";section.append(a);}if(row.deliveryChangeStatus){const d=document.createElement("p");d.textContent=row.deliveryChangeStatus==="paid"?"配送変更：お支払い済み":row.deliveryChangeStatus==="issued"?"配送変更：お支払い待ち":"配送変更：確認中";section.append(d);}if(row.deliveryPaymentPath&&/^\/delivery-payment\/[a-f0-9-]{72}$/.test(row.deliveryPaymentPath)){const a=document.createElement("a");a.className="primary";a.href=row.deliveryPaymentPath;a.textContent="配送変更1,500円のお支払い";section.append(a);}if(row.gift){const gift=fanElement("section",null,"dialog-note");gift.append(fanElement("h3","あなたの好きな音楽を、大切な人にも。"),fanElement("p","追加予約や紹介で応援していただけます。"),reservationGiftActions(view,row.gift,row.quantity));section.append(gift);}lookupResults.append(section);}}catch(e){if(round===lookupRound)set("lookup-message",e.message);}finally{if(round===lookupRound)button.disabled=false;}});
  async function loadCampaign() {
    const response = await fetch(`/api/campaign?${params}`);
    if (!response.ok) throw new Error("予約状況を取得できませんでした。");
    data = await response.json();
    render();
    try { initializeFanPanel(view,data); } catch {}
  }

  loadCampaign().catch((error) => set("booking-note", error.message));
}

document.querySelectorAll("[data-fan-discovery]").forEach(root => {
  const grid = root.querySelector("[data-fan-grid]");
  if (!grid) return;
  const cards = Array.from(grid.querySelectorAll("[data-release-card]"));
  const input = root.querySelector("[data-fan-search]"), sort = root.querySelector("[data-fan-sort]");
  const buttons = Array.from(root.querySelectorAll("[data-fan-filter]"));
  let state = "all";
  const normalize = value => String(value || "").normalize("NFKC").toLocaleLowerCase("ja-JP").trim();
  function renderCatalog() {
    const terms = normalize(input.value).split(/\s+/).filter(Boolean);
    const ordered = [...cards];
    if (sort.value === "deadline") ordered.sort((a,b) => Number(b.dataset.state === "open") - Number(a.dataset.state === "open") || Number(a.dataset.deadline) - Number(b.dataset.deadline));
    let count = 0;
    for (const card of ordered) {
      const match = (state === "all" || state === card.dataset.state) && terms.every(term => normalize(card.dataset.search).includes(term));
      card.hidden = !match;
      if (match) count++;
      grid.append(card);
    }
    buttons.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.fanFilter === state)));
    root.querySelector("[data-fan-count]").textContent = count + "作品";
    root.querySelector("[data-fan-no-results]").hidden = count !== 0;
  }
  input.addEventListener("input", renderCatalog);
  sort.addEventListener("change", renderCatalog);
  buttons.forEach(button => button.addEventListener("click", () => { state = button.dataset.fanFilter; renderCatalog(); }));
  root.querySelector("[data-fan-reset]").addEventListener("click", () => { state = "all"; input.value = ""; sort.value = "default"; renderCatalog(); input.focus(); });
});


function fanElement(tag,text,cls){
  const el=document.createElement(tag);if(text!=null)el.textContent=text;if(cls)el.className=cls;return el;
}
function fanButton(label,action,cls="secondary"){
  const b=fanElement("button",label,cls);b.type="button";b.addEventListener("click",action);return b;
}
function fanInput(label,type="text",max=0){
  const row=fanElement("label",label),input=document.createElement(type==="textarea"?"textarea":"input");
  if(type!=="textarea")input.type=type;if(max)input.maxLength=max;
  row.append(input);return {row,input};
}
function fanAttribution(view){
  const key="touchcd-attribution:"+view.dataset.artist+":"+view.dataset.project;
  const valid=(v,f)=>/^[a-z0-9_-]{1,48}$/i.test(v||"")?v.toLowerCase():f;
  const url=new URL(location.href);let result;
  try{result=JSON.parse(sessionStorage.getItem(key)||"null");}catch{}
  if(url.searchParams.has("utm_source")||!result||!result.visitor){
    let source=valid(url.searchParams.get("utm_source"),"direct"),medium=valid(url.searchParams.get("utm_medium"),"none");
    if(source==="direct"&&document.referrer){
      try{const ref=new URL(document.referrer);if(ref.origin!==location.origin){source=ref.hostname.includes("facebook")?"facebook":ref.hostname.includes("instagram")?"instagram":ref.hostname.includes("google")?"google":"external";medium="referral";}}catch{}
    }
    // Retain an existing tagged session when moving between pages.
    if(!result||result.source!==source||result.medium!==medium)result={source,medium,visitor:crypto.randomUUID()};
    try{sessionStorage.setItem(key,JSON.stringify(result));}catch{}
  }
  return result;
}
function initializeFanPanel(view,campaignData){
  if(campaignData.campaign.demo||view.querySelector("#fan-extras"))return;
  const integrated=view.querySelector("[data-growth]");
  const attribution=fanAttribution(view);
  const q=new URLSearchParams({artist:view.dataset.artist,project:view.dataset.project});
  const endpoint="/api/fans?"+q;
  async function api(body){
    const response=await fetch(endpoint,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:undefined);
    const result=await response.json();if(!response.ok)throw Error(result.error||"通信に失敗しました。");return result;
  }
  if(!integrated)api({action:"visit",...attribution}).catch(()=>{});
  const panel=fanElement("section",null,"fan-community");panel.id=integrated?"fan-extras":"fan-community";
  panel.append(fanElement("h2",integrated?"活動報告・応援メッセージ":"ファンの皆さまと、一緒に。"));
  const actions=fanElement("div",null,"fan-community-actions");
  const live=fanElement("p");live.setAttribute("role","status");
  const content=fanElement("div",null,"fan-community-content");
  if(integrated){const optional=fanElement("details",null,"fan-extra-options");optional.append(fanElement("summary","通知・応援メッセージを送る"),actions);panel.append(live,content,optional);}else panel.append(actions,live,content);
  const anchor=view.querySelector(".izumi-landing-booking")||view.querySelector(".izumi-order")||view.querySelector(".reservation-card");
  if(integrated)integrated.after(panel);
  else if(anchor&&anchor.closest(".izumi-hero"))anchor.closest(".izumi-hero").after(panel);
  else if(anchor&&anchor.parentElement?.classList.contains("project-layout"))anchor.parentElement.after(panel);
  else if(anchor)anchor.after(panel);
  else view.append(panel);
  const dialog=document.createElement("dialog");dialog.setAttribute("aria-labelledby","fan-dialog-heading");
  const heading=fanElement("h2");heading.id="fan-dialog-heading";
  const close=fanButton("閉じる",()=>dialog.close());const body=fanElement("div");
  const feedback=fanElement("p");feedback.setAttribute("role","status");dialog.append(heading,body,feedback,close);document.body.append(dialog);
  function showForm(purpose,poll){
    if(dialog.open)dialog.close();
    const names={favorite:"締切のお知らせを受け取る",follow:"アーティストをフォロー",vote:"アンケートに回答する",message:"応援メッセージを送る"};
    heading.textContent=names[purpose];body.replaceChildren();feedback.textContent="";
    const form=document.createElement("form"),mail=fanInput("メールアドレス","email",254);mail.input.required=true;mail.input.autocomplete="email";
    form.append(mail.row);
    let extra=()=>({});
    if(purpose==="vote"){
      const field=document.createElement("fieldset");field.append(fanElement("legend",poll.question));
      poll.options.forEach((option,i)=>{const label=fanElement("label",null),r=document.createElement("input");r.type="radio";r.name="fan-vote";r.value=i;r.required=true;label.append(r,document.createTextNode(option));field.append(label);});
      form.append(field);extra=()=>({pollId:poll.id,choice:Number(form.elements["fan-vote"].value)});
    }
    if(purpose==="message"){
      const nickname=fanInput("公開用ニックネーム（空欄は匿名）","text",40),message=fanInput("応援メッセージ","textarea",400);
      message.input.required=true;form.append(fanElement("p","予約済みのメールアドレスを使ってください。個人情報は記載しないでください。管理者の承認後に公開されます。"),nickname.row,message.row);
      extra=()=>({nickname:nickname.input.value,message:message.input.value});
    }
    const consent=fanInput({favorite:"この作品の予約締切通知をメールで受け取ることに同意します。",follow:"このアーティストの新作案内をメールで受け取ることに同意します。",vote:"重複投票防止のためメール認証を行うことに同意します。",message:"ニックネームとメッセージの公開・予約確認のためのメール認証に同意します。"}[purpose],"checkbox");
    consent.input.required=true;form.append(consent.row);
    const code=fanInput("6桁の認証コード","text",6);code.input.pattern="[0-9]{6}";code.input.inputMode="numeric";code.input.autocomplete="one-time-code";code.row.hidden=true;code.input.disabled=true;
    const submit=fanElement("button","認証コードを受け取る","primary");submit.type="submit";
    form.append(code.row,submit);body.append(form);
    let id=null,confirmedEmail="",payload=null;
    form.addEventListener("submit",async e=>{
      e.preventDefault();submit.disabled=true;feedback.textContent="";
      try{
        if(!id){
          confirmedEmail=mail.input.value;payload=extra();
          const result=await api({action:"code",email:confirmedEmail,purpose,consent:consent.input.checked});
          id=result.id;
          Array.from(form.elements).forEach(el=>{if(el!==code.input&&el!==submit)el.disabled=true;});
          code.row.hidden=false;code.input.disabled=false;code.input.required=true;submit.textContent="認証して完了";feedback.textContent="メールを確認してください。有効期限10分。";code.input.focus();
        }else{
          await api({action:"confirm",id,email:confirmedEmail,purpose,code:code.input.value,consent:true,...payload});
          body.replaceChildren(fanElement("p",{favorite:"締切通知に登録しました。予約が完了すると再勧誘は停止します。",follow:"フォローしました。新作公開時にお知らせします。",vote:"投票を受け付けました。",message:"送信しました。承認後に公開されます。"}[purpose]));
          feedback.textContent="完了しました。";
        }
      }catch(error){feedback.textContent=error.message;}finally{submit.disabled=false;}
    });
    dialog.showModal();
  }
  if(campaignData.accepting)actions.append(fanButton("気になる・締切通知",()=>showForm("favorite")));
  if(!integrated)actions.append(growthQuickShare(view),growthLink(view));
  actions.append(fanButton(campaignData.campaign.artist+"をフォロー",()=>showForm("follow")),fanButton("予約者の応援メッセージ",()=>showForm("message")));
  function render(result){
    content.replaceChildren();
    if(result.audio&&!integrated){
      const article=fanElement("article",null,"fan-community-card");article.append(fanElement("h3","楽曲試聴"),fanElement("p",result.audio.title));
      const audio=document.createElement("audio");audio.controls=true;audio.preload="none";audio.src=result.audio.url;article.append(audio);content.append(article);
    }
    if(result.posts.length){
      const article=fanElement("article",null,"fan-community-card");article.append(fanElement("h3","活動報告・お知らせ"));
      for(const p of result.posts){const entry=fanElement("div",null,"fan-community-entry");entry.append(fanElement("h4",p.title),fanElement("small",new Date(p.created_at).toLocaleDateString("ja-JP",{timeZone:"Asia/Tokyo"})),fanElement("p",p.body));article.append(entry);}
      content.append(article);
    }
    if(result.messages.length){
      const article=fanElement("article",null,"fan-community-card");article.append(fanElement("h3","ファンからの応援"));
      for(const p of result.messages){const entry=fanElement("div",null,"fan-community-entry");entry.append(fanElement("strong",p.nickname),fanElement("p",p.message));article.append(entry);}
      content.append(article);
    }
    if(result.poll){
      const article=fanElement("article",null,"fan-community-card");article.append(fanElement("h3","ファン参加型アンケート"),fanElement("p",result.poll.question),fanButton("回答する",()=>showForm("vote",result.poll)));content.append(article);
    }
  }
  api().then(render).catch(()=>{live.textContent="お知らせの読み込みに失敗しました。予約機能は引き続き利用できます。";});
}
function addFanMessageAfterBooking(view,result,artist){
  if(!result.fanToken)return;
  const form=document.createElement("form");form.id="booking-fan-message";form.className="dialog-note";
  const q=new URLSearchParams({artist:view.dataset.artist,project:view.dataset.project});
  const nickname=fanInput("公開用のお名前・ニックネーム（任意）","text",40),message=fanInput("応援メッセージ","textarea",400),consent=fanInput("確認・承認後、ニックネームとメッセージが作品ページに公開されることに同意します。","checkbox");
  nickname.input.placeholder="空欄の場合は匿名になります";
  message.input.placeholder="音楽との思い出や、作品への期待、応援の気持ちなど";
  message.input.rows=4;
  message.input.required=true;consent.input.required=true;
  const feedback=fanElement("p");feedback.setAttribute("role","status");
  const submit=fanElement("button","応援メッセージを送る","secondary");submit.type="submit";
  form.append(
    fanElement("h3","あなたの応援の言葉を届けてください"),
    fanElement("p","この作品を応援してくださり、本当にありがとうございます。"),
    fanElement("p",`${artist || "アーティスト"}への想いや、作品を楽しみにしている気持ちを、ぜひひとことお聞かせください。あなたの言葉が、作品の実現を目指すアーティストの励みになり、これから予約を考えている方の後押しにもなります。`),
    fanElement("p","短いひとことでも大歓迎です。投稿は任意で、書かなくても予約は完了しています。"),
    nickname.row,message.row,fanElement("p","400文字まで。メールアドレス・住所などの個人情報は書かないでください。"),consent.row,submit,feedback
  );
  form.addEventListener("submit",async e=>{
    e.preventDefault();submit.disabled=true;
    try{
      const response=await fetch("/api/fans?"+q,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"message",reservationId:result.id,token:result.fanToken,nickname:nickname.input.value,message:message.input.value,consent:consent.input.checked})});
      const out=await response.json();if(!response.ok)throw Error(out.error||"送信できませんでした。");
      form.replaceChildren(fanElement("h3","温かい応援をありがとうございます"),fanElement("p","応援メッセージを受け付けました。管理者が内容を確認した後、作品ページに掲載されます。"));
    }catch(error){feedback.textContent=error.message;submit.disabled=false;}
  });
  $("finish-reserve").before(form);
}


function reservationGiftActions(view,gift,quantity){
  const group=fanElement("div",null,"fan-community-actions");
  const url=new URL(view.dataset.sharePath||"/artists/"+encodeURIComponent(view.dataset.artist)+"/"+encodeURIComponent(view.dataset.project),location.origin);
  url.searchParams.set("utm_source","fan_share");url.searchParams.set("utm_medium","referral");
  try{const shared=new URL(gift?.shareUrl);if(shared.origin===location.origin&&shared.pathname===url.pathname&&/^gift-[a-f0-9]{32}$/.test(shared.searchParams.get("utm_source")||"")&&shared.searchParams.get("utm_medium")==="referral"){url.search=shared.search;}}catch{}
  const msg="好きな音楽を紹介します。touchCDの作品ページはこちらです。";
  if(quantity<5&&/^\/gift-reservation\/[a-f0-9-]{36}\/[a-f0-9]{64}$/.test(gift?.editPath||"")){
    const max=Number(gift.maxQuantity??5),target=quantitySuggestion(quantity,max);
    if(target&&Number.isSafeInteger(gift.unitPrice)&&gift.unitPrice>=0&&Number.isSafeInteger(gift.shippingFee)&&gift.shippingFee>=0){
      const offer=fanElement("section",null,"quantity-upsell");offer.append(fanElement("h3","あと"+(target-quantity)+"個、音楽を贈りませんか？"),fanElement("p","合計"+target+"個。自分用と、友人や家族への贈り物に。"),fanElement("p","追加商品代金 "+money((target-quantity)*gift.unitPrice)+" ／ 後日のお支払い予定 "+money(target*gift.unitPrice+gift.shippingFee)+"（税込"+(gift.shippingFee?"・送料込":"")+"）"),fanElement("p",gift.shippingFee?"追加の送料はありません。今のお支払いは0円です。":"今のお支払いは0円です。"));
      if(gift.shippingFee>0)offer.append(fanElement("p","追加分を1個ずつ別注文する場合と比べ、送料 "+money(quantityShippingSavings(target-quantity+1,gift.shippingFee))+"お得。","quantity-savings"));
      const suggested=fanElement("a","合計"+target+"個の追加内容を確認","primary");suggested.href=gift.editPath+"?suggest="+target;offer.append(suggested);group.append(offer);
    }
    if(max>quantity){const edit=fanElement("a","ほかの個数に変更する（今は0円）","secondary");edit.href=gift.editPath;group.append(edit);}
  }
  const line=fanElement("a","LINEで友達に紹介する","secondary");line.href="https://social-plugins.line.me/lineit/share?url="+encodeURIComponent(url.href)+"&text="+encodeURIComponent(msg);
  const fb=fanElement("a","Facebookで紹介する","secondary");fb.href="https://www.facebook.com/sharer/sharer.php?u="+encodeURIComponent(url.href);
  const status=fanElement("p");status.setAttribute("role","status");
  const fallback=fanElement("input");fallback.type="text";fallback.readOnly=true;fallback.hidden=true;fallback.setAttribute("aria-label","紹介用URL");
  const copy=async()=>{try{await navigator.clipboard.writeText(url.href);status.textContent="紹介URLをコピーしました。";}catch{fallback.value=url.href;fallback.hidden=false;fallback.focus();fallback.select();status.textContent="表示されたURLをコピーしてください。";}};
  group.append(line,fb,fanButton("紹介URLをコピー",copy));
  if(typeof navigator.share==="function")group.append(fanButton("ほかのアプリで紹介",async()=>{try{await navigator.share({title:"touchCDの作品紹介",text:msg,url:url.href});}catch(e){if(e.name!=="AbortError")await copy();}}));
  group.append(status,fallback);return group;
}

function growthMusicUrl(view){
  const path=view.dataset.sharePath||"/artists/"+encodeURIComponent(view.dataset.artist)+"/"+encodeURIComponent(view.dataset.project);
  const url=new URL(path,location.origin);if(url.origin!==location.origin)throw Error("invalid share path");url.hash="fan-community";return url;
}
function growthQuickShare(view){
  const group=fanElement("div",null,"fan-community-actions"),status=fanElement("p");
  status.setAttribute("role","status");
  const fallback=fanElement("input");fallback.type="text";fallback.readOnly=true;fallback.hidden=true;fallback.setAttribute("aria-label","音楽紹介リンク");
  let personal="",profileVersion=0;
  const generic=growthMusicUrl(view);
  const urlFor=channel=>{
    if(personal)return personal;
    const url=new URL(generic);
    url.searchParams.set("utm_source","fan_share");
    url.searchParams.set("utm_medium","referral");
    url.searchParams.set("utm_content",channel);
    return url.href;
  };
  const msg="あなたに聴いてほしい音楽があります。無料で聴ける紹介ページです。";
  async function copy(channel){
    const url=urlFor(channel);
    try{await navigator.clipboard.writeText(url);status.textContent="音楽紹介リンクをコピーしました。";fallback.hidden=true;}
    catch{fallback.value=url;fallback.hidden=false;fallback.focus();fallback.select();status.textContent="表示されたリンクをコピーしてください。";}
  }
  const line=fanElement("a","LINEで曲を送る","secondary"),fb=fanElement("a","Facebookで共有","secondary");
  function refresh(){
    line.href="https://social-plugins.line.me/lineit/share?url="+encodeURIComponent(urlFor("line"))+"&text="+encodeURIComponent(msg);
    fb.href="https://www.facebook.com/sharer/sharer.php?u="+encodeURIComponent(urlFor("facebook"));
  }
  refresh();
  group.append(line,fb,fanButton("リンクをコピー",()=>copy("copy")));
  if(typeof navigator.share==="function")group.append(fanButton("ほかのアプリで共有",async()=>{
    try{await navigator.share({title:"好きな音楽を紹介します",text:msg,url:urlFor("share")});}
    catch(e){if(e.name!=="AbortError")await copy("share");}
  }));
  group.append(status,fallback);
  const q=new URLSearchParams({artist:view.dataset.artist,project:view.dataset.project});
  function setPersonal(p){
    try{const u=new URL(p?.shareUrl);if(u.origin===location.origin&&u.pathname.startsWith("/f/")&&/^[a-f0-9]{32}$/.test(u.pathname.slice(3))){personal=u.href;refresh();}}catch{}
  }
  fetch("/api/growth?"+q,{cache:"no-store"}).then(r=>r.ok?r.json():null).then(p=>{if(!profileVersion)setPersonal(p);}).catch(()=>{});
  group.addEventListener("touchcd-growth-profile",e=>{profileVersion++;personal="";setPersonal(e.detail);refresh();});
  return group;
}
function growthLink(view){
  const a=fanElement("a","無料ファン登録・紹介成果を見る","secondary");
  const url=growthMusicUrl(view);url.hash="fan-account";
  const attribution=fanAttribution(view);
  if(attribution?.source?.startsWith("fan-"))url.searchParams.set("ref",attribution.source.slice(4));a.href=url.href;
  return a;
}
function initializeGrowthPage(view){
  const root=$("growth-account"),q=new URLSearchParams({artist:view.dataset.artist,project:view.dataset.project}),endpoint="/api/growth?"+q;
  const ref=/^[a-f0-9]{32}$/.test(view.dataset.ref||"")?view.dataset.ref:"";
  const listen=document.querySelector("[data-growth-audio]")||view;
  const audio=listen.querySelector(".growth-player audio"),player=listen.querySelector(".growth-player-ui");
  if(audio&&player){
    const play=player.querySelector(".growth-play"),path=play.querySelector("path"),progress=player.querySelector("progress"),time=player.querySelector(".growth-time"),notice=listen.querySelector(".growth-audio-status");
    const clock=n=>Math.floor(n/60)+":"+String(Math.floor(n%60)).padStart(2,"0");
    function sync(){const paused=audio.paused||audio.ended;play.setAttribute("aria-label",paused?"試聴を再生":"試聴を一時停止");path.setAttribute("d",paused?"M8 4v16l13-8z":"M6 4h4v16H6z M14 4h4v16h-4z");if(Number.isFinite(audio.duration)&&audio.duration>0){progress.max=audio.duration;progress.value=audio.currentTime;time.textContent=clock(audio.paused&&audio.currentTime===0?audio.duration:audio.currentTime)+" / "+clock(audio.duration);}}
    if(/30秒/.test(audio.getAttribute("aria-label")||""))time.textContent="0:30";
    for(const name of ["loadedmetadata","durationchange","timeupdate","play","pause","ended"])audio.addEventListener(name,sync);
    function fallback(){player.hidden=true;audio.hidden=false;audio.controls=true;listen.querySelector(".growth-player-fallback").hidden=false;notice.textContent="試聴できない場合は再読み込みしてください。";}
    audio.addEventListener("error",fallback);
    play.addEventListener("click",async()=>{try{if(audio.paused){if(audio.ended)audio.currentTime=0;await audio.play();}else audio.pause();sync();}catch{fallback();}});
    audio.hidden=true;player.hidden=false;listen.querySelector(".growth-player-fallback").hidden=true;sync();
  }
  const modal=$("growth-dialog"),formRoot=$("growth-form");
  const quick=growthQuickShare(view);
  quick.classList.add("growth-share-actions");
  view.querySelector("#growth-share").append(quick);
  if(ref){
    const key="touchcd-attribution:"+view.dataset.artist+":"+view.dataset.project;
    let visit;try{visit=JSON.parse(sessionStorage.getItem(key)||"null");}catch{}
    if(visit?.source!=="fan-"+ref)visit={source:"fan-"+ref,medium:"referral",visitor:crypto.randomUUID()};
    try{sessionStorage.setItem(key,JSON.stringify(visit));}catch{}
    fetch("/api/fans?"+q,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"visit",...visit})}).catch(()=>{});
    view.querySelectorAll('a[href*="作品"],a[href*="/works/"],a[href*="/artists/"]').forEach(a=>{const u=new URL(a.href);if(u.origin===location.origin){u.searchParams.set("utm_source",visit.source);u.searchParams.set("utm_medium","referral");a.href=u.href;}});
  }
  if(!ref){
    const visit=fanAttribution(view);
    fetch("/api/fans?"+q,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"visit",...visit})}).catch(()=>{});
  }
  async function call(body){
    const r=await fetch(endpoint,body?{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)}:{cache:"no-store"});
    const data=await r.json();if(!r.ok)throw Error(data.error||"通信に失敗しました。");return data;
  }
  function link(label,href){const a=fanElement("a",label,"secondary");a.href=href;return a;}
  function form(mode="join"){
    const title=fanElement("h2",mode==="join"?"無料ファン登録":"マイページにログイン");title.id="growth-form-heading";
    const close=fanButton("閉じる",()=>modal.close(),"growth-text-button growth-close");
    formRoot.replaceChildren(close,title,fanElement("p","購入予約とは別の無料サービスです。メール認証だけで利用できます。"));
    const select=fanElement("div",null,"fan-community-actions");
    select.append(fanButton(mode==="join"?"登録済みの方はこちら":"初めての方はこちら",()=>form(mode==="join"?"login":"join"),"growth-text-button"));formRoot.append(select);
    const f=document.createElement("form"),mail=fanInput("メールアドレス","email",254),consent=fanInput(mode==="join"?"無料ファン登録・紹介計測・本人確認のためのメールアドレス利用に同意します。購入義務はありません。":"本人確認のためのメールアドレス利用に同意します。","checkbox"),weekly=fanInput("週間活動報告・応援活動のメールを受け取る（任意）","checkbox"),code=fanInput("6桁の認証コード","text",6),status=fanElement("p");
    mail.input.required=true;mail.input.autocomplete="email";consent.input.required=true;code.input.pattern="[0-9]{6}";code.input.inputMode="numeric";code.input.autocomplete="one-time-code";code.input.disabled=true;code.row.hidden=true;status.setAttribute("role","status");
    const submit=fanElement("button","認証コードを受け取る","primary");submit.type="submit";
    f.append(mail.row,consent.row,...(mode==="join"?[weekly.row]:[]),code.row,submit,status);formRoot.append(f);if(!modal.open)modal.showModal();
    let id,confirmedEmail,optIn;
    f.addEventListener("submit",async e=>{
      e.preventDefault();submit.disabled=true;status.textContent="";
      try{
        if(!id){confirmedEmail=mail.input.value;optIn=weekly.input.checked;const r=await call({action:"code",mode,email:confirmedEmail,consent:consent.input.checked});id=r.id;mail.input.disabled=consent.input.disabled=weekly.input.disabled=true;code.row.hidden=false;code.input.disabled=false;code.input.required=true;submit.textContent="認証して完了";status.textContent="メールを確認してください。有効期限10分。";code.input.focus();}
        else render(await call({action:"confirm",mode,email:confirmedEmail,id,code:code.input.value,consent:true,weekly:optIn,ref}));
      }catch(error){status.textContent=error.message;}finally{submit.disabled=false;}
    });
  }
  function render(p){
    if(modal.open)modal.close();
    quick.dispatchEvent(new CustomEvent("touchcd-growth-profile",{detail:p}));
    root.replaceChildren(fanElement("h3","あなたの紹介成果"),fanElement("p","無料ファン登録済み・購入予約とは別です。"));
    const stats=fanElement("div",null,"fan-community-content growth-stats");
    for(const [label,n] of [["紹介ページ訪問（計測セッション）",p.stats.visits],["新しい無料ファン",p.stats.fans],["紹介経由の予約件数",p.stats.reservations],["現在有効な予約個数",p.stats.units]]){const card=fanElement("article",null,"fan-community-card");card.append(fanElement("h3",String(n)),fanElement("p",label));stats.append(card);}
    root.append(stats,fanElement("p","紹介先の個人情報は表示しません。訪問数は人数ではなく計測セッションの概算です。"));
    const card=fanElement("img");card.src="/f/"+p.id+"/card.svg";card.alt="音楽紹介カード・QRコード";card.width=450;card.loading="lazy";
    const url=fanElement("input");url.readOnly=true;url.value=p.shareUrl;url.setAttribute("aria-label","専用紹介URL");
    const status=fanElement("p");status.setAttribute("role","status");
    const actions=fanElement("div",null,"fan-community-actions");
    actions.append(fanButton("紹介URLをコピー",async()=>{try{await navigator.clipboard.writeText(p.shareUrl);status.textContent="コピーしました。";}catch{url.select();status.textContent="URLを選択してコピーしてください。";}}),
      fanButton("SNSで共有",async()=>{try{if(navigator.share)await navigator.share({title:"好きな音楽を紹介します",url:p.shareUrl});else{await navigator.clipboard.writeText(p.shareUrl);status.textContent="紹介URLをコピーしました。SNSに貼り付けてください。";}}catch(e){if(e.name!=="AbortError")status.textContent="紹介URLをコピーして共有してください。";}}),
      link("LINEで紹介","https://social-plugins.line.me/lineit/share?url="+encodeURIComponent(p.shareUrl)),
      link("Facebookで紹介","https://www.facebook.com/sharer/sharer.php?u="+encodeURIComponent(p.shareUrl)),
      fanButton("紹介カードをPNG保存",async()=>{try{const img=new Image();img.src=card.src;await img.decode();const canvas=document.createElement("canvas");canvas.width=900;canvas.height=720;canvas.getContext("2d").drawImage(img,0,0,900,720);const blob=await new Promise(resolve=>canvas.toBlob(resolve,"image/png"));if(!blob)throw Error();const u=URL.createObjectURL(blob);const a=document.createElement("a");a.href=u;a.download="touchCD-music-card.png";a.click();setTimeout(()=>URL.revokeObjectURL(u),1000);}catch{status.textContent="画像保存に失敗しました。紹介カードを長押しして保存してください。";}}));
    const details=fanElement("details",null,"growth-details");
    details.append(fanElement("summary","紹介カード・QRコード・専用URL"),card,url,actions,fanElement("p","画像や紹介URLはSNSで共有できます。マイページやメールアドレスは公開されません。"));
    root.append(details);
    const weekly=fanInput("週間活動報告・応援活動の通知をメールで受け取る","checkbox"),publicStats=fanInput("公開紹介ページ・カードに紹介した無料ファン人数を表示する（任意）","checkbox");
    weekly.input.checked=p.weekly;publicStats.input.checked=p.publicStats;
    const settings=fanElement("details",null,"growth-details");
    settings.append(fanElement("summary","通知・プライバシー設定"),weekly.row,publicStats.row,fanButton("設定を保存",async()=>{try{const next=await call({action:"settings",weekly:weekly.input.checked,publicStats:publicStats.input.checked});render(next);}catch(e){status.textContent=e.message;}}),fanButton("ログアウト",async()=>{try{await call({action:"logout"});quick.dispatchEvent(new CustomEvent("touchcd-growth-profile",{detail:null}));showEntry();}catch(e){status.textContent=e.message;}}));
    root.append(settings,status);
  }
  function showEntry(){
    if(modal.open)modal.close();
    root.replaceChildren();
    const join=fanButton("無料ファンになる",()=>form("join"),"primary");
    const login=fanButton("登録済みの方はこちら",()=>form("login"),"growth-text-button");
    const choices=fanElement("div",null,"growth-entry-actions");
    choices.append(join,login);root.append(choices);
  }
  call().then(render).catch(showEntry);
}
const growthView=document.querySelector("[data-growth]");
if(growthView)initializeGrowthPage(growthView);
// Anonymous per-session event collection; no form values are sent.
const funnelSeen=new Set();
function funnelTrack(view,event){
  try{
    const izumi=/^\/works\/izumi-wada(?:\/|$)/.test(location.pathname);
    if(!izumi&&!document.querySelector("[data-track-funnel]"))return;
    const v=view?.dataset?.project?view:izumi?{dataset:{artist:"izumi-wada",project:"a-jazz-date-with-izumi"}}:null;
    if(!v?.dataset?.artist)return;
    const attribution=fanAttribution(v);
    if(!attribution?.visitor)return;
    const key=attribution.visitor+"|"+event;
    if(funnelSeen.has(key))return;
    funnelSeen.add(key);
    const q=new URLSearchParams({artist:v.dataset.artist,project:v.dataset.project});
    fetch("/api/fans?"+q,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"funnel",visitor:attribution.visitor,event}),keepalive:true}).then(r=>{if(!r.ok)funnelSeen.delete(key);}).catch(()=>funnelSeen.delete(key));
  }catch{}
}
if(/^\/works\/izumi-wada(?:\/|$)/.test(location.pathname)||document.querySelector("[data-track-funnel]")){
  const v=document.querySelector("[data-project]")||growthView;
  funnelTrack(v,"page_view");
  const page=document.querySelector("[data-track-funnel]")?"top":location.pathname.replace(/\/$/,"").split("/")[3]||"top";
  if(["top","product","experience","artist","making","payment","delivery","live","faq","reserve"].includes(page))funnelTrack(v,"page_"+page);
  document.querySelectorAll("audio").forEach(el=>el.addEventListener("play",()=>funnelTrack(v,"audio_play"),{once:true}));
  document.addEventListener("click",e=>{if(e.target.closest('a[href="#izumi-order"],a[href$="#izumi-order"],a[href="#reserve"],a[href$="#reserve"]'))funnelTrack(v,"reserve_link");});
  const scroll=()=>{const max=document.documentElement.scrollHeight-innerHeight;if(max>0&&scrollY/max>=.5)funnelTrack(v,"scroll_half");};
  addEventListener("scroll",scroll,{passive:true});
  setTimeout(()=>{if(document.visibilityState==="visible")funnelTrack(v,"stay_30s");},30000);
}

const reasonRoot=document.querySelector("[data-funnel-feedback]");
if(reasonRoot){reasonRoot.addEventListener("click",async e=>{
  const btn=e.target.closest("button[data-reason]");if(!btn)return;
  const v=document.querySelector("[data-project]");if(!v)return;
  const buttons=Array.from(reasonRoot.querySelectorAll("button"));buttons.forEach(b=>b.disabled=true);
  try{const attribution=fanAttribution(v),q=new URLSearchParams({artist:v.dataset.artist,project:v.dataset.project});
    const r=await fetch("/api/fans?"+q,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"funnel",visitor:attribution.visitor,event:btn.dataset.reason})});
    if(!r.ok)throw Error("feedback");set("reservation-feedback-result","ご協力ありがとうございます。回答を受け付けました。");
  }catch{buttons.forEach(b=>b.disabled=false);set("reservation-feedback-result","送信できませんでした。もう一度お試しください。");}
});}
