// FindAnAI search suggestions: local autocomplete over tools-data.js.
// No external calls. Usage: FindanaiSuggest(inputEl) — needs window.FINDANAI_TOOLS.
(function(){
function catName(slug){var m=(window.FINDANAI_CATEGORIES||[]).find(function(x){return x[0]===slug});return m?m[1]:slug}
window.FindanaiSuggest=function(input){
  if(!input||!window.FINDANAI_TOOLS)return;
  input.setAttribute('autocomplete','off');
  var box=document.createElement('div');box.className='suggest-box';box.setAttribute('role','listbox');box.hidden=true;
  input.parentNode.style.position='relative';input.parentNode.appendChild(box);
  var items=[],active=-1;
  function close(){box.hidden=true;items=[];active=-1;input.removeAttribute('aria-activedescendant')}
  function pick(t){location.href='/ai-tools/'+t.slug+'/'}
  function render(list){
    items=list;active=-1;
    if(!list.length){close();return}
    box.innerHTML=list.map(function(t,i){return '<button type="button" class="suggest-item" role="option" id="sg-'+i+'" data-i="'+i+'">'+(t.logo?'<img class="sg-logo" src="'+t.logo+'" alt="" onerror="this.remove()">':'')+'<strong>'+t.name+'</strong> <span>'+t.categories.map(catName).join(' · ')+'</span></button>'}).join('');
    box.hidden=false;
    box.querySelectorAll('.suggest-item').forEach(function(b){b.addEventListener('mousedown',function(e){e.preventDefault();pick(items[+b.dataset.i])})});
  }
  function mark(){box.querySelectorAll('.suggest-item').forEach(function(b,i){b.classList.toggle('active',i===active);if(i===active){input.setAttribute('aria-activedescendant','sg-'+i);b.scrollIntoView({block:'nearest'})}})}
  input.addEventListener('input',function(){
    var q=input.value.trim().toLowerCase();if(q.length<2){close();return}
    var hits=window.FINDANAI_TOOLS.filter(function(t){return t.name.toLowerCase().indexOf(q)>=0||t.categories.some(function(c){return catName(c).toLowerCase().indexOf(q)>=0||c.indexOf(q)>=0})}).slice(0,7);
    render(hits);
  });
  input.addEventListener('keydown',function(e){
    if(box.hidden)return;
    if(e.key==='ArrowDown'){e.preventDefault();active=Math.min(active+1,items.length-1);mark()}
    else if(e.key==='ArrowUp'){e.preventDefault();active=Math.max(active-1,0);mark()}
    else if(e.key==='Enter'&&active>=0){e.preventDefault();pick(items[active])}
    else if(e.key==='Escape'){close()}
  });
  input.addEventListener('blur',function(){setTimeout(close,120)});
};
})();
