// Mekanlar sayfası: harita üzerinde konum onaylama / kaydırma, mekan ekleme, düzenleme, kaldırma.
// index.html içindeki $, toast, explain, val, db, records ortaktır; gömülü liste mekanlar.js'ten gelir.
// CloudKit "Venue" kaydı (recordName "venue-<id>") gömülü mekanın üzerine yazar ya da yeni mekan ekler.
const VCATS = {kafe:"Kafe",restoran:"Restoran / Lokanta",esnaf:"Esnaf",eczane:"Eczane",hastane:"Hastane",otel:"Otel",atolye:"Sanat / Atölye",kuafor:"Kuaför",kitap:"Kitap / Plak"};
const VPREFIX = "venue-";
const CENTER = [41.0578, 28.9805];

const VenuePanel = (() => {
  let venues = [], venueRecords = new Map(), loadedOK = false;
  let map, markers = new Map(), pin = null, original = null;
  let sel = null;        // seçili mekan (kopya); isNew ise henüz kaydedilmemiş
  let dirty = false, busy = false;
  let status = "bekleyen", query = "", cat = "", pendingPick = null;

  const tr = s => (s||"").toLocaleLowerCase("tr");
  const byName = (a,b) => a.name.localeCompare(b.name,"tr");
  const upcoming = id => records.filter(r => val(r,"venueId")===id && val(r,"category")==="etkinlik" && (val(r,"eventDate")||0) >= new Date().setHours(0,0,0,0)).length;
  const meters = (a,b) => L.latLng(a.lat,a.lng).distanceTo([b.lat,b.lng]);

  function fromRecord(r){
    return {id:r.recordName.slice(VPREFIX.length), name:val(r,"name")||"", cat:val(r,"category")||"esnaf", address:val(r,"address")||"",
      hours:val(r,"hours")||"", phone:val(r,"phone")||"", info:val(r,"info")||"", tags:val(r,"tags")||[],
      lat:val(r,"latitude"), lng:val(r,"longitude"), featured:!!val(r,"featured"), servesAlcohol:!!val(r,"servesAlcohol"),
      petFriendly:!!val(r,"petFriendly"), hidden:!!val(r,"hidden"), confirmed:!!val(r,"locationConfirmed")};
  }

  function rebuild(){
    const builtin = new Set(BUILTIN_VENUES.map(v=>v.id));
    venues = BUILTIN_VENUES.map(v => {
      const r = venueRecords.get(v.id);
      return r ? {...fromRecord(r), builtin:true} : {...v, hidden:false, confirmed:false, builtin:true};
    });
    for(const [id,r] of venueRecords) if(!builtin.has(id)) venues.push({...fromRecord(r), builtin:false});
    venues.sort(byName);
    fillVenueSelect();
  }

  // Etkinlik formundaki mekan listesi de buradan beslenir; yeni eklenen mekan orada hemen görünür.
  function fillVenueSelect(){
    const s=$("venue"), keep=s.value;
    s.querySelectorAll("optgroup").forEach(g=>g.remove());
    for(const k in VENUE_NAME) delete VENUE_NAME[k];
    venues.forEach(v=>VENUE_NAME[v.id]=v.name);
    for(const [k,label] of Object.entries(VCATS)){
      const og=document.createElement("optgroup"); og.label=label;
      venues.filter(v=>v.cat===k && !v.hidden).forEach(v=>og.appendChild(new Option(v.name,v.id)));
      if(og.children.length) s.appendChild(og);
    }
    if(keep && ![...s.options].some(o=>o.value===keep)) s.appendChild(new Option((VENUE_NAME[keep]||keep)+" (kaldırılmış)",keep));
    s.value=keep;
  }

  async function load(){
    const map_=new Map();
    let res=await db.performQuery({recordType:"Venue",sortBy:[{fieldName:"updatedAt",ascending:true}]},{resultsLimit:200});
    for(;;){
      if(res.hasErrors) throw res.errors[0];
      res.records.forEach(r=>{ if(r.recordName.startsWith(VPREFIX)) map_.set(r.recordName.slice(VPREFIX.length),r); });
      if(!res.moreComing) break;
      res=await db.performQuery(res);
    }
    venueRecords=map_; loadedOK=true; rebuild();
  }

  async function start(){
    rebuild();
    try{ await load(); }
    catch(err){ toast("Mekan değişiklikleri yüklenemedi, kaydetme kapalı. "+explain(err)); }
    renderList(); drawMarkers(); syncButtons();
  }

  // ---------- liste ----------
  function visible(v){
    if(status==="kaldirilan") { if(!v.hidden) return false; }
    else if(v.hidden) return false;
    if(status==="bekleyen" && v.confirmed) return false;
    if(status==="onayli" && !v.confirmed) return false;
    if(cat && v.cat!==cat) return false;
    return !query || tr(v.name+" "+v.address).includes(tr(query));
  }

  function renderList(){
    const live=venues.filter(v=>!v.hidden), ok=live.filter(v=>v.confirmed).length;
    $("vProgress").textContent=`${ok} / ${live.length} konum onaylı`;
    $("vBar").style.width=(live.length?ok/live.length*100:0)+"%";
    const counts={bekleyen:live.length-ok,onayli:ok,tum:live.length,kaldirilan:venues.length-live.length};
    $("vFilters").querySelectorAll(".chip").forEach(c=>{ c.setAttribute("aria-pressed",String(c.dataset.k===status)); c.querySelector("span").textContent=counts[c.dataset.k]; });
    const box=$("vRows"); box.innerHTML="";
    const list=venues.filter(visible);
    if(!list.length){
      const d=document.createElement("div"); d.className="empty";
      d.textContent=query||cat?"Aramana uyan mekan yok.":status==="bekleyen"?"Bütün konumlar onaylandı.":status==="kaldirilan"?"Kaldırılmış mekan yok.":"Bu bölümde mekan yok.";
      box.appendChild(d); return;
    }
    for(const v of list){
      const b=document.createElement("button"); b.type="button"; b.className="vrow"; b.dataset.id=v.id;
      if(sel&&sel.id===v.id) b.setAttribute("aria-current","true");
      b.innerHTML='<i class="dot"></i><div style="min-width:0"><div class="title"></div><div class="meta"></div></div>';
      b.querySelector(".dot").classList.add(v.hidden?"off":v.confirmed?"ok":"wait");
      b.querySelector(".title").textContent=v.name;
      b.querySelector(".meta").textContent=[VCATS[v.cat]||v.cat, v.address].filter(Boolean).join(" · ");
      b.onclick=()=>pick(v.id);
      box.appendChild(b);
    }
  }

  // ---------- harita ----------
  function initMap(){
    if(map || !window.L) return;
    const osm=L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:20,maxNativeZoom:19,attribution:"© OpenStreetMap"});
    const sat=L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",{maxZoom:20,maxNativeZoom:19,attribution:"© Esri, Maxar"});
    map=L.map("vMap",{layers:[osm],zoomControl:true}).setView(CENTER,15);
    L.control.layers({"Harita":osm,"Uydu":sat},null,{collapsed:false}).addTo(map);
    map.on("click",e=>{ if(sel) movePin(e.latlng.lat,e.latlng.lng); });
  }

  function drawMarkers(){
    if(!map) return;
    markers.forEach(m=>m.remove()); markers.clear();
    venues.filter(visible).forEach(v=>{
      if(sel && sel.id===v.id) return;
      const m=L.marker([v.lat,v.lng],{icon:L.divIcon({className:"",html:`<i class="mdot ${v.hidden?"off":v.confirmed?"ok":"wait"}"></i>`,iconSize:[18,18],iconAnchor:[9,9]}),title:v.name,keyboard:false});
      const t=document.createElement("span"); t.textContent=v.name;
      m.bindTooltip(t,{direction:"top",offset:[0,-8]}); m.on("click",()=>pick(v.id)); m.addTo(map); markers.set(v.id,m);
    });
  }

  function drawPin(center){
    if(pin){ pin.remove(); pin=null; }
    if(original){ original.remove(); original=null; }
    if(!map || !sel) return;
    pin=L.marker([sel.lat,sel.lng],{draggable:true,zIndexOffset:1000,icon:L.divIcon({className:"",html:'<i class="mpin"></i>',iconSize:[34,44],iconAnchor:[17,42]})}).addTo(map);
    pin.on("drag",e=>{ const p=e.target.getLatLng(); sel.lat=p.lat; sel.lng=p.lng; touched(); syncCoord(); });
    pin.on("dragend",drawGhost);
    if(center) map.setView([sel.lat,sel.lng],Math.max(map.getZoom(),18));
  }

  // Kaydırılan pinin eski yeri soluk kalır, aradaki fark görünür.
  function drawGhost(){
    if(original){ original.remove(); original=null; }
    const s=saved(); if(!map||!s||meters(s,sel)<1) return;
    original=L.layerGroup([
      L.circleMarker([s.lat,s.lng],{radius:7,color:"#777",weight:2,fillOpacity:.2,interactive:false}),
      L.polyline([[s.lat,s.lng],[sel.lat,sel.lng]],{color:"#e63946",weight:2,dashArray:"5 5",interactive:false})]).addTo(map);
  }

  function movePin(lat,lng){
    sel.lat=lat; sel.lng=lng; touched();
    if(pin) pin.setLatLng([lat,lng]);
    syncCoord(); drawGhost();
  }

  // ---------- seçim ve form ----------
  const saved = () => sel && !sel.isNew ? venues.find(v=>v.id===sel.id) : null;

  function pick(id){
    if(sel && sel.id===id) return;
    guard(()=>open({...venues.find(v=>v.id===id)}));
  }

  function guard(next){
    if(!dirty){ next(); return; }
    pendingPick=next; $("vUnsaved").hidden=false; $("vUnsaved").scrollIntoView({block:"nearest"});
  }

  function open(v){
    sel=v; dirty=!!v.isNew; $("vUnsaved").hidden=true; $("vConfirm").hidden=true; pendingPick=null;
    $("vEmpty").hidden=true; $("vForm").hidden=false;
    $("vTitle").textContent=v.isNew?"Yeni mekan":v.name;
    $("vName").value=v.name; $("vCat").value=v.cat; $("vAddress").value=v.address; $("vHours").value=v.hours;
    $("vPhone").value=v.phone; $("vInfo").value=v.info; $("vTags").value=(v.tags||[]).join(", ");
    $("vFeatured").checked=v.featured; $("vAlcohol").checked=v.servesAlcohol; $("vPet").checked=v.petFriendly;
    renderList(); drawMarkers(); drawPin(true); syncCoord(); syncButtons();
    const row=$("vRows").querySelector('[aria-current="true"]'); if(row) row.scrollIntoView({block:"nearest"});
    // Telefonda liste haritanın altında kalır; seçince haritaya dön.
    if(matchMedia("(max-width:860px)").matches) $("vMap").scrollIntoView({block:"start"});
  }

  function close(){
    sel=null; dirty=false; pendingPick=null; $("vForm").hidden=true; $("vEmpty").hidden=false; $("vUnsaved").hidden=true;
    drawPin(false); renderList(); drawMarkers();
  }

  function touched(){ dirty=true; syncButtons(); }

  function syncCoord(){
    $("vCoord").value=`${sel.lat.toFixed(6)}, ${sel.lng.toFixed(6)}`;
    const s=saved(), d=s?meters(s,sel):0;
    $("vState").className="tag "+(sel.hidden?"past duyuru":s&&d>=1?"scheduled":sel.confirmed?"etkinlik":"scheduled");
    $("vState").textContent=sel.isNew?"Yeni":sel.hidden?"Kaldırılmış":d>=1?`${Math.round(d)} m kaydırıldı`:sel.confirmed?"Konum onaylı":"Onay bekliyor";
    const q=encodeURIComponent([$("vName").value,$("vAddress").value,"Şişli İstanbul"].filter(Boolean).join(" "));
    $("vGoogle").href="https://www.google.com/maps/search/?api=1&query="+q;
    $("vGoogleHere").href=`https://www.google.com/maps/search/?api=1&query=${sel.lat.toFixed(6)},${sel.lng.toFixed(6)}`;
  }

  function syncButtons(){
    const off=busy||!loadedOK;
    ["vApprove","vSave","vRemove","vRestore","vConfirmYes"].forEach(i=>$(i).disabled=off);
    if(!sel) return;
    $("vApprove").hidden=sel.hidden;
    const done=sel.confirmed&&!dirty;
    $("vApprove").textContent=sel.isNew?"Ekle ve konumu onayla":done?"Konum onaylı":"Konumu onayla"; $("vApprove").disabled=off||done;
    $("vSave").textContent=sel.isNew?"Onaylamadan ekle":"Değişiklikleri kaydet"; $("vSave").disabled=off||!dirty;
    $("vUndo").hidden=!dirty||sel.isNew; $("vCancelNew").hidden=!sel.isNew;
    $("vRemove").hidden=sel.isNew||sel.hidden; $("vRestore").hidden=!sel.hidden;
  }

  function collect(){
    sel.name=$("vName").value.trim(); sel.cat=$("vCat").value; sel.address=$("vAddress").value.trim(); sel.hours=$("vHours").value.trim();
    sel.phone=$("vPhone").value.trim(); sel.info=$("vInfo").value.trim();
    sel.tags=$("vTags").value.split(",").map(t=>t.trim()).filter(Boolean);
    sel.featured=$("vFeatured").checked; sel.servesAlcohol=$("vAlcohol").checked; sel.petFriendly=$("vPet").checked;
  }

  function slug(name){
    const base=tr(name).replace(/ı/g,"i").replace(/ş/g,"s").replace(/ğ/g,"g").replace(/ç/g,"c").replace(/ö/g,"o").replace(/ü/g,"u")
      .normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,60)||"mekan";
    let id=base,n=2; while(venues.some(v=>v.id===id)) id=`${base}-${n++}`; return id;
  }

  async function write(v,{confirmed,hidden}){
    const flag=b=>({value:b?1:0});
    const rec={recordType:"Venue",recordName:VPREFIX+v.id,fields:{
      name:{value:v.name},category:{value:v.cat},address:{value:v.address||null},hours:{value:v.hours||null},phone:{value:v.phone||null},
      info:{value:v.info||null},tags:{value:v.tags.length?v.tags:null,type:"STRING_LIST"},
      latitude:{value:v.lat,type:"DOUBLE"},longitude:{value:v.lng,type:"DOUBLE"},
      featured:flag(v.featured),servesAlcohol:flag(v.servesAlcohol),petFriendly:flag(v.petFriendly),
      hidden:flag(hidden),locationConfirmed:flag(confirmed),updatedAt:{value:Date.now(),type:"TIMESTAMP"}}};
    const old=venueRecords.get(v.id); if(old) rec.recordChangeTag=old.recordChangeTag;
    const res=await db.saveRecords([rec]);
    if(res.hasErrors) throw res.errors[0];
    venueRecords.set(v.id,res.records[0]); rebuild();
  }

  async function save(opts,message,then){
    if(busy) return;
    collect();
    if(!sel.name){ toast("Mekan adı zorunlu."); $("vName").focus(); return; }
    if(!(Math.abs(sel.lat)<=90&&Math.abs(sel.lng)<=180)){ toast("Geçerli bir konum seç."); return; }
    const v={...sel}; if(v.isNew) v.id=slug(v.name);
    busy=true; syncButtons();
    try{
      await write(v,opts); dirty=false; busy=false; toast(message(v)); then(v);
    }catch(err){ toast(explain(err)); }
    finally{ busy=false; syncButtons(); }
  }

  const reopen = v => { sel=null; open({...venues.find(x=>x.id===v.id)}); };

  // Onayladıktan sonra en yakın bekleyen mekana geçer; harita sıçramadan mahalle gezilir.
  function nextPending(v){
    const rest=venues.filter(x=>!x.hidden&&!x.confirmed&&x.id!==v.id&&(!cat||x.cat===cat)&&(!query||tr(x.name+" "+x.address).includes(tr(query))));
    if(!rest.length||!$("vAuto").checked){ reopen(v); return; }
    rest.sort((a,b)=>meters(v,a)-meters(v,b)); open({...rest[0]});
  }

  // "41.05, 28.98" ya da Google Haritalar bağlantısı
  function parseCoord(t){
    const m=t.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/)||t.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/)||t.match(/(-?\d+\.\d+)\s*[,;\s]\s*(-?\d+\.\d+)/);
    if(!m) return null;
    const lat=+m[1],lng=+m[2];
    return Math.abs(lat)<=90&&Math.abs(lng)<=180?{lat,lng}:null;
  }

  function applyCoord(){
    const c=parseCoord($("vCoord").value);
    if(!c){ toast("Konum okunamadı. Örnek: 41.057800, 28.980500"); syncCoord(); return; }
    if(meters(c,sel)<.5){ syncCoord(); return; }
    movePin(c.lat,c.lng); map&&map.setView([c.lat,c.lng],Math.max(map.getZoom(),18));
    if(meters(c,{lat:CENTER[0],lng:CENTER[1]})>5000) toast("Dikkat: bu konum Bomonti'den 5 km'den uzakta.");
  }

  async function geocode(){
    const a=$("vAddress").value.trim(); if(!a){ toast("Önce adresi yaz."); return; }
    // OSM mahalle ve "No" kısımlarını sevmez: cadde/sokak + kapı numarası gönderilir.
    const street=a.replace(/No\s*:?\s*/ig," ").split(",").map(p=>p.trim()).find(p=>/(cad|sok|sk|cd)/i.test(p))||a;
    const clean=street.replace(/^.*?Mah(allesi|\.)?\s+/i,"").replace(/\bCad\.?(?=\s|$)/i,"Caddesi").replace(/\bS(ok|k)\.?(?=\s|$)/i,"Sokak").replace(/\/\S+/g,"").replace(/\s+/g," ").trim();
    $("vGeocode").disabled=true;
    try{
      const u="https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=tr&bounded=1&viewbox=28.955,41.075,29.005,41.035&q=";
      const find=async q=>(await (await fetch(u+encodeURIComponent(q))).json())[0];
      const r=await find(clean+", Şişli")||await find(clean.replace(/\s+\d+\S*$/,"")+", Şişli");
      if(!r){ toast("Adres haritada bulunamadı. Pini elle taşı."); return; }
      movePin(+r.lat,+r.lon); map&&map.setView([+r.lat,+r.lon],18);
      toast("Yaklaşık konum bulundu. Kontrol edip pini kapıya taşı.");
    }catch{ toast("Adres araması şu an çalışmıyor. Pini elle taşı."); }
    finally{ $("vGeocode").disabled=false; }
  }

  function bind(){
    for(const [k,l] of [["bekleyen","Onay bekleyen"],["onayli","Onaylı"],["tum","Tümü"],["kaldirilan","Kaldırılan"]]){
      const b=document.createElement("button"); b.className="chip"; b.type="button"; b.dataset.k=k; b.append(l+" ",document.createElement("span"));
      b.onclick=()=>{ status=k; renderList(); drawMarkers(); }; $("vFilters").appendChild(b);
    }
    for(const [k,l] of Object.entries(VCATS)){ $("vCat").appendChild(new Option(l,k)); $("vCatFilter").appendChild(new Option(l,k)); }
    $("vSearch").oninput=e=>{ query=e.target.value.trim(); renderList(); drawMarkers(); };
    $("vCatFilter").onchange=e=>{ cat=e.target.value; renderList(); drawMarkers(); };
    $("vNew").onclick=()=>guard(()=>{
      const c=map?map.getCenter():{lat:CENTER[0],lng:CENTER[1]};
      open({id:null,isNew:true,name:"",cat:"kafe",address:"",hours:"",phone:"",info:"",tags:[],lat:c.lat,lng:c.lng,featured:false,servesAlcohol:false,petFriendly:false,hidden:false,confirmed:false});
      $("vName").focus(); toast("Bilgileri yaz, sonra haritada yerine dokun ya da pini sürükle.");
    });
    $("vForm").onsubmit=e=>{ e.preventDefault(); };
    $("vForm").oninput=e=>{ if(["vCoord","vAuto"].includes(e.target.id)) return; touched(); syncCoord(); };
    $("vCoord").onchange=applyCoord;
    $("vCoord").onkeydown=e=>{ if(e.key==="Enter"){ e.preventDefault(); $("vCoord").blur(); } };
    $("vGeocode").onclick=geocode;
    $("vApprove").onclick=()=>{ const isNew=sel.isNew; save({confirmed:true,hidden:false},v=>isNew?`${v.name} eklendi, konumu onaylandı.`:`${v.name}: konum onaylandı.`,v=>isNew?reopen(v):nextPending(v)); };
    $("vSave").onclick=()=>{
      // Onaylı mekanın pini kaydırılıp yalnızca kaydedilirse onayı düşer; yeni yer ayrıca onaylanmalı.
      const s=saved(), keeps=!!s&&s.confirmed&&meters(s,sel)<1, isNew=sel.isNew;
      save({confirmed:keeps,hidden:sel.hidden},v=>isNew?`${v.name} eklendi.`:"Değişiklikler kaydedildi.",reopen);
    };
    $("vUndo").onclick=()=>{ const id=sel.id; sel=null; dirty=false; open({...venues.find(v=>v.id===id)}); };
    $("vCancelNew").onclick=close;
    $("vRemove").onclick=()=>{ const n=upcoming(sel.id); $("vConfirmText").textContent=`${saved().name} uygulamadan kaldırılacak.`+(n?` Bu mekana bağlı ${n} yaklaşan etkinlik var; etkinlikler kalır ama mekan bağlantısı görünmez.`:"")+" İstediğinde Kaldırılan listesinden geri alabilirsin."; $("vConfirm").hidden=false; $("vConfirm").scrollIntoView({block:"nearest"}); };
    $("vConfirmNo").onclick=()=>{ $("vConfirm").hidden=true; };
    $("vConfirmYes").onclick=()=>{ sel={...saved()}; openFields(); save({confirmed:sel.confirmed,hidden:true},v=>`${v.name} uygulamadan kaldırıldı.`,close); };
    $("vRestore").onclick=()=>save({confirmed:sel.confirmed,hidden:false},v=>`${v.name} uygulamaya geri eklendi.`,reopen);
    $("vStay").onclick=()=>{ $("vUnsaved").hidden=true; pendingPick=null; };
    $("vDiscard").onclick=()=>{ const n=pendingPick; dirty=false; $("vUnsaved").hidden=true; if(n) n(); };
    window.addEventListener("beforeunload",e=>{ if(dirty) e.preventDefault(); });
  }

  // Kaldırırken formdaki yarım değişiklikler kayda geçmesin.
  function openFields(){ const v=sel; open(v); }

  function show(){
    initMap();
    if(!map) toast("Harita yüklenemedi. İnternet bağlantını kontrol edip sayfayı yenile.");
    else setTimeout(()=>{ map.invalidateSize(); drawMarkers(); if(sel&&!pin) drawPin(true); },0);
    renderList(); syncButtons();
  }

  bind();
  return {start,show,hasUnsaved:()=>dirty};
})();
