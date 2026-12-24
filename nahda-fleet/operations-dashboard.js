'use strict';
(()=>{
const $=id=>document.getElementById(id);
const words={
title:['مركز متابعة الأسطول','Fleet control room','Filo kontrol merkezi'],subtitle:['متابعة الرحلات وبيانات المواقع المسجلة في شاشة واحدة','Trips and recorded locations in one workspace','Seferler ve kayıtlı konumlar tek ekranda'],home:['الرئيسية','Overview','Genel bakış'],map:['خريطة السيارات','Vehicle map','Araç haritası'],mapNote:['آخر إحداثيات متاحة، وليست ضماناً لموقع حالي.','Last recorded coordinates, not a guaranteed current position.','Son kayıtlı koordinatlar, güncel konum garantisi değildir.'],mapFull:['فتح الخريطة','Full map','Tam harita'],recent:['تحديث خلال 15 دقيقة','Updated within 15 min','15 dk içinde güncellendi'],old:['تحديث أقدم','Older update','Eski güncelleme'],alerts:['رحلات تحتاج متابعة','Trips needing attention','Takip gereken seferler'],alertNote:['تأخر التحديث لا يعني بالضرورة توقف GPS.','A delayed update does not necessarily mean GPS is off.','Gecikmiş güncelleme GPS kapalı demek değildir.'],command:['عرض غرفة العمليات','Command center','Operasyon merkezi'],latest:['آخر حركة للسيارات','Latest vehicle activity','Son araç hareketleri'],latestNote:['آخر تحديث مسجل لكل رحلة','Last recorded update per trip','Her seferin son kaydı'],allTrips:['كل الرحلات','All trips','Tüm seferler'],plate:['السيارة','Vehicle','Araç'],company:['الشركة','Company','Şirket'],place:['آخر مكان','Last place','Son konum'],status:['الحالة','Status','Durum'],time:['وقت التحديث','Updated','Güncelleme'],load:['بانتظار التحميل','Awaiting loading','Yükleme bekliyor'],road:['بالطريق','On the road','Yolda'],customs:['بانتظار التخليص','Awaiting customs','Gümrük bekliyor'],delivered:['تم التسليم اليوم','Delivered today','Bugün teslim'],empty:['لا توجد بيانات بعد','No records yet','Henüz kayıt yok'],noAlert:['لا توجد رحلات مفتوحة متأخرة عن التحديث','No open trips with overdue updates','Gecikmiş açık sefer yok'],never:['لم يصل تحديث','No update yet','Güncelleme yok'],minutes:['دقيقة','min','dk'],days:['يوم','days','gün'],mapped:['موقع ظاهر','mapped','haritada'],open:['فتح الشحنة','Open trip','Seferi aç'],sync:['آخر عرض','Last refreshed','Son yenileme'],mapError:['تعذر تحميل الخريطة؛ قائمة الرحلات متاحة.','Map unavailable; trip list remains available.','Harita kullanılamıyor; sefer listesi açık.']};
const lang=()=>window.KhotwatiI18n?.language||'ar',ix=()=>lang()==='en'?1:lang()==='tr'?2:0,w=k=>words[k]?.[ix()]||k;
const el=(tag,value,cls)=>{const n=document.createElement(tag);if(value!=null)n.textContent=String(value);if(cls)n.className=cls;return n;};
const date=v=>{const n=Date.parse(v);return Number.isFinite(n)?n:null;};
const age=t=>{const ts=date(t.last_update);return ts===null||ts>Date.now()+60000?Infinity:Math.max(0,(Date.now()-ts)/60000);};
const format=v=>date(v)===null?w('never'):new Intl.DateTimeFormat(window.KhotwatiI18n.locale,{dateStyle:'short',timeStyle:'short',timeZone:'Asia/Damascus'}).format(new Date(v));
const day=v=>new Intl.DateTimeFormat('en-CA',{year:'numeric',month:'2-digit',day:'2-digit',timeZone:'Asia/Damascus'}).format(new Date(v));
const valid=t=>typeof t.latitude==='number'&&Math.abs(t.latitude)<=90&&typeof t.longitude==='number'&&Math.abs(t.longitude)<=180;
const status=t=>window.KhotwatiI18n.t(t.status||'—');
const ageLabel=t=>{const a=age(t);return !Number.isFinite(a)?w('never'):a>=1440?Math.floor(a/1440)+' '+w('days'):Math.floor(a)+' '+w('minutes');};
let map,layer,fitKey='';
function paintMap(trips,options){
 const points=trips.filter(valid);$('opsMapCount').textContent=points.length.toLocaleString(window.KhotwatiI18n.locale)+' '+w('mapped');
 if(!window.L){$('opsMapError').hidden=false;$('opsMapError').textContent=w('mapError');return;}
 try{
  if(!map){map=L.map('opsMap',{preferCanvas:true,scrollWheelZoom:false}).setView([35.2,38.5],6);L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:19,referrerPolicy:'strict-origin-when-cross-origin',attribution:'&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'}).on('tileerror',()=>{$('opsMapError').hidden=false;$('opsMapError').textContent=w('mapError');}).addTo(map);layer=L.layerGroup().addTo(map);}
  layer.clearLayers();for(const t of points){const color=age(t)<=15?'#168765':'#c28428';const marker=L.circleMarker([t.latitude,t.longitude],{radius:8,color:'#fff',weight:2,fillColor:color,fillOpacity:.95});const popup=el('div');popup.append(el('b',t.plate||'—'),el('p',t.place||'—'),el('small',format(t.last_update)));const b=el('button',w('open'),'secondary');b.type='button';b.onclick=()=>options.openTrip(t.id);popup.append(el('p'));popup.append(b);marker.bindPopup(popup).addTo(layer);}
  const key=points.map(t=>t.id).sort().join(',');requestAnimationFrame(()=>{if($('overviewPanel').hidden)return;map.invalidateSize();if(key!==fitKey&&points.length){map.fitBounds(L.latLngBounds(points.map(t=>[t.latitude,t.longitude])),{padding:[25,25],maxZoom:9});fitKey=key;}else if(!points.length){map.setView([35.2,38.5],6);fitKey='';}});
 }catch{$('opsMapError').hidden=false;$('opsMapError').textContent=w('mapError');}
}
function paint(trips,options){
 $('v2OverviewNav').textContent=w('home');document.querySelectorAll('[data-ops-label]').forEach(n=>n.textContent=w(n.dataset.opsLabel));
 const open=trips.filter(t=>!t.closed),count=v=>v.toLocaleString(window.KhotwatiI18n.locale);
 $('opsUpdated').textContent=w('sync')+' · '+new Intl.DateTimeFormat(window.KhotwatiI18n.locale,{timeStyle:'short',timeZone:'Asia/Damascus'}).format(new Date());
 const stages=[['load','بانتظار التحميل','blue'],['road','بالطريق','cyan'],['customs','بانتظار التخليص','amber'],['delivered','تم التسليم','green']];
 $('opsStages').replaceChildren(...stages.map(([key,state,color])=>{const n=el('article',null,'ops-stage '+color);const v=key==='delivered'?trips.filter(t=>t.status===state&&date(t.last_update)!==null&&day(t.last_update)===day(Date.now())).length:open.filter(t=>t.status===state).length;n.append(el('span',w(key)),el('strong',count(v)));return n;}));
 const overdue=open.filter(t=>age(t)>15).sort((a,b)=>age(b)-age(a));$('opsAlertCount').textContent=count(overdue.length);
 $('opsAlerts').replaceChildren(...(overdue.length?overdue.slice(0,6).map(t=>{const b=el('button',null,'ops-alert-row');b.type='button';const data=el('div');data.append(el('strong',t.plate||'—'),el('small',(t.place||'—')+' · '+options.companyName(t.company_id)));b.append(el('i',null,'ops-dot overdue'),data,el('span',ageLabel(t),'ops-age'));b.onclick=()=>options.openTrip(t.id);return b;}):[el('p',w('noAlert'),'ops-empty')]));
 const rows=trips.filter(t=>date(t.last_update)!==null).sort((a,b)=>date(b.last_update)-date(a.last_update)).slice(0,8);
 $('opsLatest').replaceChildren(...rows.map(t=>{const row=el('tr');for(const v of [t.plate,options.companyName(t.company_id),t.place])row.append(el('td',v||'—'));const st=el('td');st.append(el('span',status(t),'ops-table-status'));row.append(st,el('td',format(t.last_update)));const action=el('td'),b=el('button',w('open'),'secondary');b.type='button';b.onclick=()=>options.openTrip(t.id);action.append(b);row.append(action);return row;}));
 if(!rows.length){const r=el('tr'),d=el('td',w('empty'),'ops-empty');d.colSpan=6;r.append(d);$('opsLatest').append(r);}
 $('opsSeeTrips').onclick=options.allTrips;paintMap(open,options);
}
window.KhotwatiOverview={paint};
})();
