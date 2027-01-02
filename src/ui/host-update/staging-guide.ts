// The inline player and MP4 exports share the same timelines.
export type Guide = "switch" | "update";
export const durations = { switch: 24, update: 28 };

export function drawGuide(canvas: HTMLCanvasElement, t: number, guide: Guide = "switch") {
  const updating = guide === "update";
  const c = canvas.getContext("2d")!;
  const white = "#faf9ff", dim = "#b4bad4", lilac = "#bda8ff", mint = "#74ecd2";
  const tau = Math.PI * 2;
  const ease = (v: number) => (v = Math.min(1, Math.max(0, v)), v * v * (3 - 2 * v));
  const box = (x: number, y: number, w: number, h: number, r: number, fill: string | CanvasGradient, edge?: string, line = 2) => {
    c.beginPath(); c.roundRect(x, y, w, h, r); c.fillStyle = fill; c.fill();
    if (edge) { c.strokeStyle = edge; c.lineWidth = line; c.stroke(); }
  };
  const circle = (x: number, y: number, r: number, fill: string | CanvasGradient) => {
    c.beginPath(); c.arc(x, y, r, 0, tau); c.fillStyle = fill; c.fill();
  };
  const glow = (x: number, y: number, r: number, color: string) => {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, color); g.addColorStop(1, color.slice(0, 7) + "00"); circle(x, y, r, g);
  };
  const text = (str: string, x: number, y: number, size: number, color: string | CanvasGradient = white, weight = 500, track = 0) => {
    c.font = weight + " " + size + 'px "Segoe UI", system-ui, sans-serif';
    c.letterSpacing = track + "px"; c.fillStyle = color; c.fillText(str, x, y);
  };
  const path = (d: string, color: string | CanvasGradient, width: number) => {
    c.strokeStyle = color; c.lineWidth = width; c.stroke(new Path2D(d));
  };
  const icon = (x: number, y: number, scale: number, d: string, color = dim) => {
    c.save(); c.translate(x, y); c.scale(scale, scale); path(d, color, 1.85); c.restore();
  };
  const branch = "M6 3v12m0 0a3 3 0 1 0 .01 0M18 3a3 3 0 1 0 .01 0M18 9c0 6-5 9-9 9";
  const gear = "M9 4l1-2h4l1 2 2 1 2-.1 2 3-1 2v4l1 2-2 3-2-.1-2 1-1 2h-4l-1-2-2-1-2 .1-2-3 1-2v-4L3 8l2-3 2 .1zM12 8.5a3.5 3.5 0 1 0 .01 0";
  const terminal = "M4 5l7 7-7 7M12 19h8";
  const check = "M5 12l5 5 10-11";
  const move = (start: number, end: number, u: number) => start + (end - start) * ease(u);
  function point(x: number, y: number, u: number, fromX = 1140, fromY = 595) {
    c.save(); c.translate(move(fromX, x, u), move(fromY, y, u) - Math.sin(ease(u) * Math.PI) * 56);
    const click = ease((u - 1) * 2.1);
    c.globalAlpha *= ease(u * 4) * (1 - ease((u - 1.7) * 4));
    if (click > 0) {
      c.beginPath(); c.arc(0, 0, 10 + click * 56, 0, tau);
      c.lineWidth = 5; c.strokeStyle = "rgba(226,214,255," + (1 - click) + ")"; c.stroke();
    }
    const size = 1 - .22 * Math.sin(Math.PI * Math.min(1, click * 2));
    c.scale(size, size);
    const cursor = new Path2D("M0 0L6 46L17 34L27 53L36 48L25 29L42 27Z");
    c.lineWidth = 5; c.strokeStyle = "#100f20"; c.stroke(cursor); c.fillStyle = white; c.fill(cursor); c.restore();
  }
  function focus(x: number, y: number, w: number, h: number, u: number) {
    c.save(); c.globalAlpha *= ease(u * 1.7);
    c.shadowColor = "#9667ff"; c.shadowBlur = 26;
    box(x, y, w, h, 14, "#aa8dff22", lilac, 3); c.restore();
  }
  c.save();
  c.scale(canvas.width / 1280, canvas.height / 720);
  c.lineJoin = c.lineCap = "round";
  box(0, 0, 1280, 720, 0, "#090c1b");
  glow(250, 30, 680, "#3329599c");
  glow(1020, 425, 650, "#503286ca");
  glow(1190, 710, 490, "#11669995");
  for (let n = 1; n < 210; n++) {
    const x = (n * 569.23 + n * n * .077) % 1280;
    const y = (n * 173.29 + n * n * .316 + 720 - t * (n % 3 + 1)) % 720;
    c.globalAlpha = .25 + .22 * Math.sin(n * n + t * .8);
    circle(x, y, .65 + n % 5 * .32, "#e8dcff");
  }
  c.globalAlpha = 1;
  function scene(start: number, end: number, content: () => void) {
    if (t < start || t >= end) return;
    const enter = start ? ease((t - start) / .42) : 1;
    const leave = ease((t - end + .32) / .32);
    c.save(); c.globalAlpha = enter * (1 - leave); c.translate(0, (1 - enter) * 24 - leave * 14);
    content(); c.restore();
  }
  function step(n: number, title: string, hint: string) {
    box(70, 59, 100, 48, 24, "#2c254e", "#61558b");
    text("0" + n + " / 05", 83, 92, 23, lilac, 700);
    text(title, 194, 98, 48, white, 660, -1.25);
    text(hint, 73, 164, 32, "#cecfe6", 450);
  }
  function shell() {
    box(70, 209, 1140, 455, 26, "#121525", "#49445f");
    text("Settings", 104, 272, 38, white, 650, -.8);
    box(339, 232, 730, 57, 13, "#1c2032", "#383c51");
    icon(360, 246, 1.2, "M10 3a7 7 0 1 0 .01 0M16 16l6 6");
    text("Search settings…", 408, 270, 26, dim);
    icon(1137, 244, 1.4, "M5 5l14 14M5 19L19 5");
    path("M70 310h1140", "#33374f", 2);
  }
  scene(0, 2.2, () => {
    c.save(); c.translate(935, 359); c.rotate(-.42 + .023 * t);
    for (let i = 0; i < 12; i++) {
      c.beginPath(); c.ellipse(0, 0, 315 + i * 34, 241 + i * 15, .046 * i, 0, tau);
      c.strokeStyle = "rgba(177,161,255," + (.27 - .018 * i) + ")"; c.lineWidth = 1.6; c.stroke();
    }
    for (let i = 0; i < 5; i++) {
      const a = i * 2.44 + t * .13;
      const x = (315 + i * 34) * Math.cos(a), y = (241 + i * 15) * Math.sin(a);
      glow(x, y, 27, "#bb99ffd4"); circle(x, y, 4, white);
    }
    c.restore();
    const gradient = c.createLinearGradient(770, 149, 1100, 540);
    gradient.addColorStop(0, "#ac82ff"); gradient.addColorStop(.52, "#eddbff"); gradient.addColorStop(1, "#5be4ff");
    c.save(); c.translate(0, Math.sin(t * 2) * 6);
    c.shadowColor = "#9764ff"; c.shadowBlur = 46;
    if (updating) {
      glow(935,353,264,"#624ab989");
      c.save(); c.translate(935,353); c.rotate(t*.46);
      for (let i=0;i<2;i++) {
        c.rotate(Math.PI);
        const arc="M-170 -10A170 170 0 0 1 151 -78L161 -151M151 -78L80 -95";
        path(arc,i?mint:lilac,23); path(arc,"#ffffff88",5);
      }
      c.restore();
      c.save(); c.translate(0,8*Math.sin(4*t));
      path("M935 269V402M873 345L935 407L997 345",gradient,25);
      path("M935 269V402M873 345L935 407L997 345","#ffffffaa",5); c.restore();
      path("M870 449H1000",mint,13);
    } else {
      const line = "M832 523V182M832 499C832 312 1064 436 1064 229";
      path(line, gradient, 22); path(line, "#ffffff88", 5);
      for (const [x,y,color] of [[832,182,"#bf97ff"],[832,523,"#92dcff"],[1064,229,mint]] as const) {
        glow(x,y,115,color+"85"); circle(x,y,54,gradient); circle(x,y,38,"#211c46"); circle(x,y,19,color);
        circle(x-5,y-6,6,white);
      }
    }
    c.restore();
    text("L U M I V E R S E", 82, 146, 23, "#d0c2ff", 700, 2);
    text(updating?"Update":"Switch to", 76, 289, 111, white, 700, -5);
    const g = c.createLinearGradient(70,0,530,0); g.addColorStop(0, "#be98ff"); g.addColorStop(1,"#8cd9ff");
    text(updating?"Lumiverse":"staging", 74, 412, updating?113:130, g, 740, -6);
    text("Operator settings guide", 83, 502, 35, "#d1d4e8", 450);
  });
  scene(2.2, 7.6, () => {
    const slide = ease((t - 4.28) / .54);
    step(1,"Open Settings", t < 4.5 ? "As the server owner, click the sparkle tab at the screen edge." :
      "Click the gear at the bottom of the drawer sidebar.");
    box(70,209,1140,455,26,"#121525","#49445f");
    c.save(); c.beginPath(); c.roundRect(71,210,1138,453,25); c.clip();
    for (let i = 0; i < 3; i++) {
      const y = 293 + 109*i;
      circle(168,y,29,i===1?"#415275":"#50457b");
      box(226,y-21,140,13,6,"#535372");
      box(226,y+8,i===1?330:540,11,5,"#30364b");
    }
    box(128,581,1018,54,22,"#1b2035","#383e59");
    c.translate(1210 - 510*slide,209);
    box(-79,68,91,83,17,"#2e2b49","#726799");
    icon(-61,88,1.8,"M10 4l2.3 7.7L20 14l-7.7 2.3L10 24l-2.3-7.7L0 14l7.7-2.3ZM19 1v7M15.5 4.5h7M4 1v4M2 3h4",lilac);
    if (t<4.28) focus(-77,68,75,83,t-2.55);
    box(0,0,512,455,0,"#191c30");
    box(0,0,108,455,0,"#222339","#43445c");
    text("Profile",145,61,32,white,630);
    path("M108 89h402", "#393e55",2);
    circle(310,202,70,"#383b5b");
    circle(310,182,21,"#787c9e");
    box(273,213,74,34,17,"#787c9e");
    for(let i=0;i<3;i++) box(161,322+31*i, [291,246,191][i]!,12,6,"#36394f");
    box(9,10,90,85,13,"#44396a");
    ["Profile","Reason","Preset"].forEach((label,i)=>{
      icon(38,22+104*i,1.32,["M5 21v-2q0-5 7-5t7 5v2M12 2a4.5 4.5 0 1 0 .01 0","M8 17h8M9 21h6M8 14C-3-2 27-2 16 14","M3 6h18M3 12h18M3 18h18M8 4v4M14 10v4M9 16v4"][i]!,i?dim:lilac);
      text(label,i===1?19:24,80+104*i,20,i?dim:white,540);
    });
    path("M12 357h84","#494960",2);
    icon(31,382,1.92,gear,white);
    focus(14,367,80,76,t-4.9);
    if(t>5.5){
      c.save(); c.globalAlpha *= ease((t-5.5)*3);
      box(-168,377,148,56,12,"#352e55","#8577b7");
      text("Settings",-143,414,27,white,570); c.restore();
    }
    c.restore();
    point(1172,321,(t-2.88)*.9,860,544);
    point(764,613,(t-4.95)*.76,1169,328);
  });
  scene(7.6, 11.2, () => {
    step(2,"Select Operator","Scroll down the Settings sidebar to find Operator.");
    shell();
    path("M420 311v352", "#37394e", 2);
    c.save(); c.beginPath(); c.rect(76,319,335,334); c.clip();
    const top = move(377, 377 - 264, (t - 8) / .95);
    ["Advanced","LumiHub","Illarin","Data","Diagnostics","Stream Deck","SSO","Operator","Tokenizers"].forEach((name,i)=>{
      const y = top + 66*i;
      if(i===7) { box(92,y-42,292,59,12,"#39325e"); focus(92,y-42,292,59,t-8.8); }
      icon(111,y-27,1.25,i===7?terminal:i===6?"M5 6h14v14H5zM9 6V4h6v2":"M4 5h16M4 12h10M4 19h13",i===7?lilac:dim);
      text(name,164,y,28,i===7?white:dim,i===7?660:450);
    }); c.restore();
    box(398,move(336,511,(t-8)/.95),5,82,3,"#696d88");
    if(t < 10.12) {
      text("Display",478,396,40,white,650,-1);
      for(let i=0;i<3;i++) {
        box(477,438+56*i,637,38,9,"#202638");
        box(494,452+56*i,202+97*i,10,5,"#41475e");
      }
    } else {
      ["PORT","PID","UPTIME","BRANCH","VERSION","RUNNER IPC"].forEach((label,i)=>{
        const x=456+241*(i%3), y=i<3?344:469;
        box(x,y,219,108,12,"#1c2032","#36394e");
        text(label,x+20,y+37,21,dim,600);
        if(i<3 || (updating && i===4)) box(x+20,y+65,96,12,6,"#41475e");
        else if(updating && i===3) text("staging",x+20,y+82,29,white,650);
        else text(["main","1.2.5","Connected"][i-3]!,x+20,y+82,29,i===5?mint:white,650);
      });
      text("Server Controls",457,631,30,white,650);
    }
    point(312,578,(t-8.9)*.86);
  });
  if (updating) {
    scene(11.2,18.7,()=>{
      const available=t>=14.75;
      step(3,available?"Choose Apply Update":"Check for Updates",available?
        "Apply Update appears only when an update is available.":
        "In Server Controls, check for updates on your current branch.");
      box(70,211,1140,448,26,"#121525","#49445f");
      text("RUNNER IPC",114,283,23,dim,650,1);
      circle(317,274,8,mint); text("Connected",340,284,30,mint,620);
      if(available) {
        c.save();c.globalAlpha*=ease((t-14.75)*3);
        box(854,241,308,66,33,"#153838","#337363");
        icon(877,256,1.45,check,mint);
        text("3 updates available",925,282,24,mint,600);c.restore();
      } else if(t>=13.36) {
        c.beginPath();c.arc(817,273,16,t*6,t*6+4.6);c.lineWidth=4;c.strokeStyle=lilac;c.stroke();
        text("Checking for updates...",854,282,25,lilac,570);
      }
      path("M111 330h1054","#343951",2);
      text("Server Controls",111,393,37,white,650);
      const shift=move(0,328,(t-14.75)*2.4);
      box(111,430,349,81,14,"#25293d","#464a66");
      icon(137,453,1.4,"M21 5v6h-6M3 19v-6h6M21 11A9 9 0 0 0 4 8M3 13A9 9 0 0 0 20 16",lilac);
      text("Check for Updates",185,480,28,white,570);
      if(available){
        c.save();c.globalAlpha*=ease((t-15.04)*3);
        box(480,430,308,81,14,"#bfaff8");
        icon(507,453,1.4,"M12 3v12M6 9l6 6 6-6M3 16v5h18v-5","#201637");
        text("Apply Update",557,480,29,"#201637",650);c.restore();
      }
      box(480+shift,430,328,81,14,"#25293d","#464a66");
      icon(506+shift,453,1.4,branch);text("Switch to main",560+shift,480,27,dim,550);
      const restartX=available?111:828, restartY=available?536:430;
      box(restartX,restartY,300,81,14,"#25293d","#464a66");
      text("Restart Server",restartX+57,restartY+50,27,dim,550);
      text("Shut Down",available?481:143,586,26,"#f7a8b6",550);
      if(!available)focus(111,430,349,81,t-11.65);
      focus(475,425,318,91,t-15.48);
      point(387,493,(t-12.02)*.8);
      point(702,493,(t-15.92)*.76,378,546);
    });
    scene(18.7,24.2,()=>{
      step(4,"Confirm Update & Restart","Save your work and warn everyone on the server first.");
      box(145,215,990,436,27,"#171a2e","#57526d");
      circle(220,290,32,"#473749");text("!",214,301,34,"#ffd19c",730);
      text("Apply Update",278,304,42,white,660,-.8);
      text("This will pull the latest changes (3 commits), reinstall",198,378,32,"#dadeef");
      text("dependencies, rebuild the frontend, and restart the",198,425,32,"#dadeef");
      text("server. Your browser will temporarily disconnect.",198,472,32,"#dadeef");
      text("Cancel",566,576,30,dim,550);
      box(716,524,365,82,16,"#c6afff");
      text("Update & Restart",774,575,30,"#1d1436",660);
      focus(711,519,375,92,t-20.3);point(985,586,(t-21.45)*.74);
    });
    scene(24.2,29,()=>{
      step(5,"Wait for Lumiverse to reconnect","Once you’re back, reopen the extension.");
      const u=ease((t-26.06)*2.5);
      box(279,260,722,323,28,"#15192b","#4f4c6c");
      glow(640,390,157,u?"#43e1bd55":"#7962e748");
      if(!u){
        c.beginPath();c.arc(640,384,48,t*5,t*5+4.7);c.lineWidth=9;c.strokeStyle=lilac;c.stroke();
        text("Reconnecting…",503,506,40,white,590,-.5);
      }else{
        circle(640,384,62*u,"#1e524f");
        c.save();c.globalAlpha*=u;icon(601,345,3.25,check,mint);
        text("Back online",532,512,41,mint,660,-.6);c.restore();
      }
    });
    c.restore();
    return;
  }
  scene(11.2, 15.7, () => {
    step(3,"Choose Switch to staging","Check that Branch is main and Runner IPC is connected.");
    box(70,211,1140,448,26,"#121525","#49445f");
    const cards = [["BRANCH","main"],["VERSION","1.2.5"],["RUNNER IPC","Connected"]];
    cards.forEach(([title,value],i)=>{
      const x=110+i*357; box(x,248,340,127,14,"#1c2032","#36394e");
      text(title!,x+26,293,22,dim,600,1); text(value!,x+26,345,34,i===2?mint:white,650);
    });
    text("Server Controls",112,448,35,white,650);
    box(111,481,345,73,13,"#25293d","#464a66");
    text("Check for Updates",153,527,28,white,550);
    box(478,481,360,73,13,"#302951","#7863a7");
    icon(502,499,1.5,branch,lilac); text("Switch to staging",557,527,29,white,630);
    box(860,481,293,73,13,"#25293d","#464a66"); text("Restart Server",914,527,28,white,550);
    text("Shut Down",132,615,26,"#fbacb4",550);
    if(t<13.1) {
      focus(110,248,340,127,t-11.45);
      focus(824,248,340,127,t-11.85);
    }
    focus(478,481,360,73,t-12.95); point(757,535,(t-13.09)*.76);
  });
  scene(15.7, 20.1, () => {
    step(4,"Confirm the switch","Save your work first. The server will restart for everyone.");
    box(165,221,950,416,29,"#171a2e","#57526d");
    circle(236,298,33,"#473749"); text("!",230,310,34,"#ffd19c",730);
    text("Switch Branch",295,312,42,white,650,-.8);
    text('Switch to the "staging" branch? This will checkout,',217,396,32,"#dadeef",450);
    text("pull, reinstall, rebuild, and restart the server.",217,444,32,"#dadeef",450);
    text("Cancel",570,562,30,dim,550);
    box(719,510,343,82,16,"#c6afff"); text("Switch to staging",766,561,30,"#1d1436",660);
    focus(714,505,353,92,t-16.8); point(973,568,(t-17.35)*.74);
  });
  scene(20.1, 25, () => {
    step(5,"Verify the branch","After reconnecting, check Branch in the Operator panel.");
    const connected = t >= 21.35;
    box(301,259,678,320,28,"#15192b","#4f4c6c");
    if(!connected){
      c.beginPath();c.arc(640,362,32,t*5,t*5+4.5); c.strokeStyle=lilac; c.lineWidth=8;c.stroke();
      text("Reconnecting…",504,484,40,white,590,-.5);
    } else {
      const u=ease((t-21.35)/.45);
      text("BRANCH",384,375,26,dim,650,1.5);
      text("staging",380,474,85,mint,700,-3);
      glow(826,417,142,"#43e1bd55");circle(826,417,u*69,"#1e524f");
      c.save(); c.globalAlpha*=u;icon(785,376,3.4,check,mint);c.restore();
    }
  });
  c.restore();
}
