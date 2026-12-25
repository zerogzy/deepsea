# /etc/profile.d/deepsea.sh：登录 shell（bash -lc）里找得到 claude 和 node（p3a-vm-infra design.md 决策 7、9）。
case ":${PATH}:" in
  *:/usr/local/bin:*) ;;
  *) PATH="/usr/local/bin:${PATH}" ;;
esac
case ":${PATH}:" in
  *:/home/deepsea/.local/bin:*) ;;
  *) PATH="/home/deepsea/.local/bin:${PATH}" ;;
esac
export PATH
