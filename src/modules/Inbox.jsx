import {useRef,useState} from "react";
import Icon from "../ui/Icon.jsx";
import "./inbox.css";

export default function Inbox({label="Notificações",items=[],mark,open}){
  const dialog=useRef(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const unread=items.filter(i=>!i.isRead).length;
  async function read(item){
    setBusy(true);setError("");
    try{
      if(!item?.isRead)await mark(item?.id ?? null);
      if(item){dialog.current.close();open?.(item);}
    }catch{setError("Não foi possível atualizar a leitura. Tente novamente.");}
    finally{setBusy(false);}
  }
  return <div className="unionInbox">
    <button className="uiBell" aria-label={label+" · "+unread+" não lidas"} onClick={()=>dialog.current.showModal()}>
      <Icon name="bell" size={22}/>{unread>0 && <b aria-live="polite">{unread>99?"99+":unread}</b>}
    </button>
    <dialog ref={dialog} aria-label={label} onClose={()=>setError("")}>
      <div className="uiHeading"><strong>{label}</strong><button aria-label="Fechar notificações" onClick={()=>dialog.current.close()}><Icon name="x"/></button></div>
      <div className="uiHeading"><span>{unread} não lidas</span>
        <button disabled={!unread||busy} onClick={()=>read(null)}>Marcar todas como lidas</button></div>
      {error && <p role="alert">{error}</p>}
      {!items.length && <p>Nenhuma notificação por enquanto.</p>}
      {items.map(n=><button className="uiMessage" key={n.id} data-unread={!n.isRead} disabled={busy} onClick={()=>read(n)}>
        <strong>{n.title}</strong><span>{n.body}</span>
        <small>{n.isRead?"Lida":"Nova"}{n.createdAt && " · "+new Date(n.createdAt).toLocaleString("pt-BR",{dateStyle:"short",timeStyle:"short"})}</small>
      </button>)}
    </dialog>
  </div>;
}