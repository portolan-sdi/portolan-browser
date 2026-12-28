const r=new RegExp("\\p{M}","gu"),n=/[^\p{L}\p{N} '-]/gu,o=/\s+/g;function a(e){return e.normalize("NFD").replace(r,"").toLowerCase().replace(n,"").replace(o," ").trim()}export{a as n};
//# sourceMappingURL=normalize-dvrcAk2r.js.map
