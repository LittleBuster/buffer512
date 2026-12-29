import type {Receipt} from './mcp-types.cjs';
import {ChangeError} from '../edits/project-change.cjs';

// R512 carries a short, controlled explanation. Never include a path, OS error
// or excerpt of the attempted edit. The complete error stays on Ubuntu.
export function changeFailure(error:unknown) {
  const reason=error instanceof ChangeError?error.message:'';
  const explanations=[
    [/SHA-256|изменились/,'version_changed','Версия изменилась. Перечитай файл перед правкой.'],
    [/ровно один раз/,'match_count','Фрагмент не найден или встречается несколько раз. Уточни контекст.'],
    [/диапазон строк/,'line_range','Проверь диапазон строк через file_info.'],
    [/занято/,'already_exists','Имя уже занято. Перезапись запрещена.'],
    [/пустую папку/,'not_empty','Удалить можно только пустую папку.'],
    [/совпадает|нет изменений/,'no_change','Правка не меняет содержимое файла.'],
    [/Размер исходника/,'too_large','Размер файла превышает возможности текстового движка.'],
    [/резервн|копи/i,'backup_failed','Не удалось сохранить копию исходного файла.'],
    [/содержимое|непуст/,'invalid_text','Проверь содержимое текстового файла.'],
  ] as const;
  for(const [match,code,error] of explanations)if(match.test(reason))return {code,error};
  return {code:'path_or_access',error:'Проверь путь, тип файла и права доступа на Ubuntu.'};
}

interface Outcome {
  operation_id:string;
  operation:string;
  status:string;
  at:number;
  code?:string;
}

// Only metadata survives a new grant. The full reply can only be recovered
// by the same signed session, immediately after the interrupted request.
export function operationHistory(){
  const entries=new Map<string,{scope:string;outcome:Outcome}>();
  return function open(rootId:string,mode:string,git:boolean){
    const scope=JSON.stringify([rootId,mode,git]);
    let latest:string|undefined;
    return {
      save(id:string,operation:string,status:string,code?:string){
        if(operation==='operation_status'||operation==='transfer_stats')return;
        if(status!=='not_received')latest=id;
        entries.set(id,{scope,outcome:{operation_id:id,operation,status,at:Date.now(),code}});
        if(entries.size>128)entries.delete(entries.keys().next().value!);
      },
      get(id:unknown){
        const key=typeof id==='string'?id:latest;
        const entry=key?entries.get(key):undefined;
        return entry?.scope===scope?entry.outcome:{operation_id:key,status:'unknown'};
      },
    };
  };
}

export function restoredReply(receipt:Receipt|undefined,id:string):Receipt{
  return receipt?.nonce===id?receipt:{v:1,nonce:id,status:'unknown'};
}
