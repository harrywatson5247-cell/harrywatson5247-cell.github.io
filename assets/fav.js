// Favourites: stored ONLY in the visitor's own browser (localStorage). No server, no account.
function favList(){try{return JSON.parse(localStorage.getItem('findanai_favs')||'[]')}catch(e){return[]}}
function bindFavs(){document.querySelectorAll('[data-fav]').forEach(function(b){
  var slug=b.getAttribute('data-fav');var favs=favList();
  b.textContent=favs.includes(slug)?'★ Saved':'☆ Save';
  b.onclick=function(){var f=favList();var i=f.indexOf(slug);if(i>=0)f.splice(i,1);else f.push(slug);localStorage.setItem('findanai_favs',JSON.stringify(f));bindFavs()};
})}
document.addEventListener('DOMContentLoaded',bindFavs);
