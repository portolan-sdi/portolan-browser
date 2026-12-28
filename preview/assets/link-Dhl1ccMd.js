import{S as i}from"./reference-CYqewj_3.js";import{i as n}from"./utils-Cjt5NgQp.js";class s extends i{constructor(e,t=null){super(e,t)}get isLink(){return!0}getObjectType(){return"Link"}get isPreview(){return this.rel==="preview"}static fromLinks(e,t=null){return Array.isArray(e)?e.filter(r=>n(r)).map(r=>r instanceof s?r:new s(r,t)):[]}}export{s as L};
//# sourceMappingURL=link-Dhl1ccMd.js.map
