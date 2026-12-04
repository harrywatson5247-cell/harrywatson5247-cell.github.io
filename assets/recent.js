// Recently viewed tools: stored ONLY in the visitor's own browser
// (localStorage), like Favourites. No server, no account, nothing leaves the device.
(function(){
var KEY='findanai_recent';
function list(){try{return JSON.parse(localStorage.getItem(KEY)||'[]')}catch(e){return[]}}
function save(l){try{localStorage.setItem(KEY,JSON.stringify(l.slice(0,8)))}catch(e){}}
var m=location.pathname.match(/^\/ai-tools\/([^\/]+)\/$/);
if(m){
  var h1=document.querySelector('h1');
  var entry={slug:m[1],name:h1?h1.textContent.trim():m[1],url:location.pathname};
  var l=list().filter(function(x){return x.slug!==entry.slug});l.unshift(entry);save(l);
}
var sec=document.getElementById('recentlyViewed');
if(sec){
  var l2=list();
  if(l2.length){
    sec.hidden=false;
    document.getElementById('recentGrid').innerHTML=l2.map(function(x){
      return '<div class="card"><h3><a href="'+x.url+'">'+x.name+'</a></h3><p><a href="'+x.url+'">View details</a></p></div>'}).join('');
  }
}
})();
