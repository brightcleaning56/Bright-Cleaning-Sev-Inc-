window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments)}window.gtag=gtag;gtag("js",new Date());gtag("config","G-KXN0JFWZ8G",{allow_google_signals:false,allow_ad_personalization_signals:false});var s=document.createElement("script");s.async=true;s.src="https://www.googletagmanager.com/gtag/js?id=G-KXN0JFWZ8G";document.head.appendChild(s);
// Records a GA4 event. Used for a completed form (generate_lead). Send only a form name, never field values.
window.bcTrack=function(name,params){try{if(typeof gtag==="function")gtag("event",name,params||{});if(name==="generate_lead"&&window.BC_AW_CONVERSION&&typeof gtag==="function"){if(!window.__bcAwConfigured){gtag("config",window.BC_AW_CONVERSION.split("/")[0]);window.__bcAwConfigured=true}gtag("event","conversion",{send_to:window.BC_AW_CONVERSION})}}catch(e){}};
// Google Ads conversion for a completed quote form. Leave empty until the owner creates the conversion in Google Ads.
// Format: "AW-XXXXXXXXXX/LABEL". While empty, nothing changes on the site.
window.BC_AW_CONVERSION="";
