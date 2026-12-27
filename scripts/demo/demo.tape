Output "/demo.gif"
Set Shell bash
Set FontSize 20
Set Width 960
Set Height 660
Set Padding 20
Set Theme "Catppuccin Mocha"
Set TypingSpeed 40ms

Hide
Type "PS1='\[\e[1;34m\]\W\[\e[0m\] $ '; clear" Enter
Show

Type "cat portler.yml" Enter
Sleep 3s

Type "portler up -d" Enter
Wait+Screen /started in background/
Sleep 2.5s

Hide
Type "clear" Enter
Show
Type "# A second checkout of the same project, at the same time" Enter
Sleep 600ms
Type "git worktree add -q ../shop-new-cart && cd ../shop-new-cart" Enter
Sleep 600ms
Type "portler up -d | tail -2" Enter
Wait+Screen /started in background/
Sleep 1s

Type "portler ps --all" Enter
Sleep 5s
