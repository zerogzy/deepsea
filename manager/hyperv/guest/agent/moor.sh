# /etc/profile.d/moor.sh：登录 shell（bash -lc）里找得到 claude 和 node（p3a-vm-infra design.md 决策 7、9）。
case ":${PATH}:" in
  *:/usr/local/bin:*) ;;
  *) PATH="/usr/local/bin:${PATH}" ;;
esac
case ":${PATH}:" in
  *:/home/moor/.local/bin:*) ;;
  *) PATH="/home/moor/.local/bin:${PATH}" ;;
esac
export PATH
