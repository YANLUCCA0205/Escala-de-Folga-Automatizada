import { useRef, useState } from "react";
import { currentYearMonth } from "../domain/scheduleEngine.js";
import { competenceStatus, states, stepMonth } from "../domain/competenceStatus.js";
import Icon from "./Icon.jsx";
import "./competence.css";

const names = "Janeiro Fevereiro Março Abril Maio Junho Julho Agosto Setembro Outubro Novembro Dezembro".split(" ");

export default function CompetencePicker({ value, onChange, db, unitId, own = false, showStatus = true }) {
  const dialog = useRef(null);
  const grid = useRef(null);
  const [year, month] = value.split("-").map(Number);
  const [browse, setBrowse] = useState(year);
  const choose = next => {
    dialog.current.close();
    if (next !== value) onChange(next);
  };
  function keys(event, i) {
    const next = { ArrowRight: i+1, ArrowLeft: i-1, ArrowUp: i-3, ArrowDown: i+3, Home: 0, End: 11 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    grid.current.children[Math.min(11, Math.max(0, next))].focus();
  }
  return <div className="competence">
    <button type="button" aria-label="Mês anterior" onClick={() => choose(stepMonth(value,-1))}><Icon name="chevronLeft"/></button>
    <button type="button" aria-haspopup="dialog" onClick={() => {
      setBrowse(year);
      dialog.current.showModal();
      grid.current.children[month-1].focus();
    }}><Icon name="calendar"/>{names[month-1]} de {year}</button>
    <button type="button" aria-label="Próximo mês" onClick={() => choose(stepMonth(value,1))}><Icon name="chevronRight"/></button>
    <dialog ref={dialog} aria-label="Escolher competência">
      <div className="competence-row"><strong>Competência</strong>
        <select className="erp-input" aria-label="Ano" value={browse} onChange={e => setBrowse(Number(e.target.value))}>
          {Array.from({length: 21}, (_, i) => browse - 10 + i).filter(y => y >= 1000 && y <= 9999)
            .map(y => <option key={y}>{y}</option>)}
        </select>
      </div>
      <div className="competence-grid" ref={grid}>
        {names.map((name,i) => {
          const ym = browse + "-" + String(i+1).padStart(2,"0");
          const state = showStatus ? competenceStatus(db,unitId,ym,own) : null;
          const visible = state && (!own || state === "PUBLISHED");
          const label = visible ? name + " · " + states[state][0] : name;
          return <button type="button" key={name} aria-label={label} title={label} aria-pressed={ym === value}
            onKeyDown={e => keys(e,i)} onClick={() => choose(ym)}>
            {visible && <b data-state={state}>{states[state][1]}</b>}{name.slice(0,3)}
          </button>;
        })}
      </div>
      {showStatus && <div className="competence-key">{Object.entries(states).filter(([id]) => !own || id === "PUBLISHED")
        .map(([id,[label,mark]]) => <span key={id}><b data-state={id}>{mark}</b> {label}</span>)}</div>}
      <div className="competence-row"><button type="button" onClick={() => choose(currentYearMonth())}>Mês atual</button>
        <button type="button" onClick={() => dialog.current.close()}>Fechar</button></div>
    </dialog>
  </div>;
}
