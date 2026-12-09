const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,X-Telegram-Init-Data"
};
const json = (data, status=200) => new Response(JSON.stringify(data), {status, headers:{...cors,"Content-Type":"application/json; charset=utf-8","Cache-Control":"no-store"}});
const enc = new TextEncoder();
async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, {name:"HMAC",hash:"SHA-256"}, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(message)));
}
const hex = bytes => [...bytes].map(b=>b.toString(16).padStart(2,"0")).join("");
async function verifyInitData(initData, token) {
  if (!initData || !token) return null;
  const p = new URLSearchParams(initData);
  const hash = p.get("hash");
  if (!hash) return null;
  p.delete("hash");
  const check = [...p.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>k+"="+v).join("\n");
  const secret = await hmac(enc.encode("WebAppData"), token);
  const calculated = hex(await hmac(secret, check));
  if (calculated !== hash) return null;
  const authDate = Number(p.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now()/1000-authDate)>86400) return null;
  try { const u=JSON.parse(p.get("user")||"{}"); return u.id ? u : null; } catch { return null; }
}
async function auth(req, env) {
  const u = await verifyInitData(req.headers.get("X-Telegram-Init-Data"), env.BOT_TOKEN);
  if (!u) throw new Error("Не удалось подтвердить Telegram. Открой Mini App через бота.");
  await env.DB.prepare("INSERT INTO users(telegram_id,username,first_name,photo_url) VALUES(?,?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET username=excluded.username,first_name=excluded.first_name,photo_url=excluded.photo_url")
    .bind(String(u.id),u.username||null,u.first_name||null,u.photo_url||null).run();
  const row=await env.DB.prepare("SELECT telegram_id,username,first_name,vip_until FROM users WHERE telegram_id=?").bind(String(u.id)).first();
  return row;
}
const isVip = u => !!u.vip_until && Date.parse(u.vip_until)>Date.now();
async function sendBot(env, method, body) {
  const r=await fetch("https://api.telegram.org/bot"+env.BOT_TOKEN+"/"+method,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  return r.json();
}
async function route(req, env) {
  const url=new URL(req.url);
  if (req.method==="OPTIONS") return new Response(null,{headers:cors});
  if (url.pathname==="/telegram/webhook" && req.method==="POST") {
    if (env.WEBHOOK_SECRET && req.headers.get("X-Telegram-Bot-Api-Secret-Token")!==env.WEBHOOK_SECRET) return json({ok:false},403);
    const update=await req.json();
    if (update.pre_checkout_query) {
      const q=update.pre_checkout_query;
      const parts=String(q.invoice_payload||"").split(":");
      const validPayload=parts.length===3 && parts[0]==="autoradar-vip" && parts[1]===String(q.from.id);
      await sendBot(env,"answerPreCheckoutQuery",{pre_checkout_query_id:q.id,ok:q.currency==="XTR" && validPayload});
    }
    const m=update.message;
    if (m?.successful_payment) {
      const pay=m.successful_payment, uid=String(m.from.id);
      const payloadParts=String(pay.invoice_payload||"").split(":");
      const payloadMatches=payloadParts.length===3 && payloadParts[0]==="autoradar-vip" && payloadParts[1]===uid;
      if (pay.currency==="XTR" && payloadMatches) {
        const exists=await env.DB.prepare("SELECT telegram_payment_charge_id FROM payments WHERE telegram_payment_charge_id=?").bind(pay.telegram_payment_charge_id).first();
        if (!exists) {
          const until=new Date(Date.now()+30*86400000).toISOString();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO payments(telegram_payment_charge_id,telegram_id,amount,currency) VALUES(?,?,?,?)").bind(pay.telegram_payment_charge_id,uid,pay.total_amount,pay.currency),
            env.DB.prepare("UPDATE users SET vip_until=? WHERE telegram_id=?").bind(until,uid)
          ]);
          await sendBot(env,"sendMessage",{chat_id:m.chat.id,text:"🎉 Оплата получена! AutoRadar VIP активирован на 30 дней. Теперь доступно 50 поисков в сутки."});
        }
      }
    }
    if (m?.text==="/start") await sendBot(env,"sendMessage",{chat_id:m.chat.id,text:"Добро пожаловать в AutoRadar! Открой приложение через кнопку меню бота, чтобы искать автомобили."});
    return json({ok:true});
  }
  if (url.pathname==="/api/me" && req.method==="GET") {
    try {
      const u=await auth(req,env), vip=isVip(u), day=new Date().toISOString().slice(0,10);
      const usage=await env.DB.prepare("SELECT searches FROM daily_usage WHERE telegram_id=? AND usage_day=?").bind(u.telegram_id,day).first();
      return json({ok:true,user:{telegram_id:u.telegram_id,username:u.username,first_name:u.first_name},plan:vip?"vip":"free",used_today:usage?.searches||0,vip_until:vip?u.vip_until:null});
    } catch(e) { return json({error:e.message},401); }
  }
  if (url.pathname==="/api/search" && req.method==="GET") {
    try {
      const u=await auth(req,env), vip=isVip(u), limit=vip?50:3, day=new Date().toISOString().slice(0,10);
      const upd=await env.DB.prepare("INSERT INTO daily_usage(telegram_id,usage_day,searches) VALUES(?,?,1) ON CONFLICT(telegram_id,usage_day) DO UPDATE SET searches=searches+1 WHERE searches < ?").bind(u.telegram_id,day,limit).run();
      const usage=await env.DB.prepare("SELECT searches FROM daily_usage WHERE telegram_id=? AND usage_day=?").bind(u.telegram_id,day).first();
      if (!upd.meta.changes) return json({error:"Дневной лимит исчерпан: "+limit+" поиска(ов)."},429);
      const q=url.searchParams.get("q")||"", city=url.searchParams.get("city")||"";
      const min=Number(url.searchParams.get("min_price")||0), max=Number(url.searchParams.get("max_price")||0), year=Number(url.searchParams.get("year_min")||0);
      const rows=await env.DB.prepare("SELECT id,brand,model,price,year,mileage_km,city,description,source_url FROM listings WHERE (?='' OR brand LIKE '%'||?||'%' OR model LIKE '%'||?||'%' OR (brand||' '||model) LIKE '%'||?||'%') AND (?=0 OR price>=?) AND (?=0 OR price<=?) AND (?=0 OR year>=?) AND (?='' OR city LIKE '%'||?||'%') ORDER BY created_at DESC LIMIT 50")
       .bind(q,q,q,q,min,min,max,max,year,year,city,city).all();
      return json({items:rows.results||[],used_today:usage?.searches||1,limit});
    } catch(e) { return json({error:e.message},401); }
  }
  if (url.pathname==="/api/vip/invoice" && req.method==="POST") {
    try {
      const u=await auth(req,env);
      const price=Number(env.VIP_PRICE_STARS||"100");
      if (!Number.isInteger(price)||price<1) return json({error:"Неверно задана цена VIP."},500);
      const payload="autoradar-vip:"+u.telegram_id+":"+crypto.randomUUID();
      const result=await sendBot(env,"createInvoiceLink",{title:"AutoRadar VIP на 30 дней",description:"50 поисков автомобилей в сутки и уведомления о новых объявлениях.",payload,currency:"XTR",prices:[{label:"VIP на 30 дней",amount:price}]});
      if (!result.ok) return json({error:result.description||"Не удалось создать счёт."},502);
      return json({invoice_link:result.result});
    } catch(e) { return json({error:e.message},401); }
  }
  return json({error:"Not found"},404);
}
export default { fetch: route };