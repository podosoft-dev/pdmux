package cli

import (
	"os/exec"
	"strings"
	"testing"
)

// Exercise the installed plugin as JavaScript, recording the stdin of its
// child processes without executing a program or opening a client connection.
func TestOpenCodeConversation(t *testing.T) {
	t.Run("[TC-PDCOORD-222] only root user text and a complete final assistant message reach the hook", func(t *testing.T) {
		node, err := exec.LookPath("node")
		if err != nil {
			t.Skip("node not installed")
		}
		source := strings.Replace(opencodePlugin("/no/agent"), `import { spawn } from "node:child_process";`, `
 const events=[];
 const spawn=()=>({on(){},stdin:{on(){},end:payload=>events.push(JSON.parse(payload))}});
 `, 1)
		source += `
 const parts=[{type:"text",text:"body"},{type:"text",text:"skip",synthetic:true},{type:"reasoning",text:"skip"}];
 const info={id:"m2",sessionID:"top",role:"assistant",time:{completed:3},finish:"stop"};
 const plugin=await PdmuxActivity({client:{session:{
   get:async ({path:{id}})=>({data:{id,parentID:id==="top"?undefined:"top"}}),
   message:async ()=>({data:{info,parts}}),
 }}});
 for (const sessionID of ["sub","top"]) await plugin["chat.message"]({}, {message:{id:"m1",sessionID,role:"user"},parts});
 for (const change of [{time:{}},{error:{}},{finish:"tool-calls"},{sessionID:"sub"},{}]) {
   await plugin.event({event:{type:"message.updated",properties:{info:{...info,...change}}}});
 }
 await new Promise(resolve=>setImmediate(resolve));
 const messages=events.filter(e=>e.event==="conversation.message");
 if(messages.length!==2 || messages.some(e=>e.text!=="body"||!e.primary||e.session_id!=="top") ||
   messages.map(m=>m.role).sort().join()!=="assistant,user") throw Error("wrong message");
 `
		cmd := exec.Command(node, "--input-type=module")
		cmd.Env = []string{"HOME=" + t.TempDir()}
		cmd.Stdin = strings.NewReader(source)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%v: %s", err, out)
		}
	})
}
